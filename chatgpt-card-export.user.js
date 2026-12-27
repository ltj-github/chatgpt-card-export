// ==UserScript==
// @name         ChatGPT 智能卡片导出工具｜SVG
// @namespace    https://tabbit.local/userscripts/chatgpt-card-svg-export
// @version      4.0.0
// @description  智能卡片导出工具：极简半透明工具栏，复制 HTML / SVG / PNG / 源码，下载 SVG
// @author       Tabbit
// @icon          https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/icons/file-earmark-code-fill.svg?v=4.0.0
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @connect      *
// @noframes
// ==/UserScript==

async function run(args) {
  // 在 ChatGPT 的「智能卡片」(div[data-d-component="card"]) 右上角追加图标工具栏：
  // 把整张卡片（标题 + 内嵌 SVG + 分隔线 + 注释）合成为一张完整的 SVG，
  // 可以复制为 HTML（粘贴到 PPT/Word 保留超链接与可编辑文字）、复制 SVG 矢量图 / PNG / 源码，
  // 或者下载 SVG 文件。
  // v2.0 起：普通 Markdown 区块（标题 + 段落 + 表格，例如「两种方案对比」）同样支持。
  // v4.0 起：移除 HTML / PPTX 文件导出；PowerPoint 会剥离 SVG 内超链接，链接保留走「复制为 HTML」。
  // 该函数既是用户脚本的核心，也可以直接在页面里执行（可重复执行，会先清理旧实例）。

  var NS = '__tabbitCardSvgExport__';
  var old = globalThis[NS];
  if (old && typeof old.destroy === 'function') {
    try { old.destroy(); } catch (e) {}
  }

  var CARD_SEL = '[data-d-component="card"],div[data-d-component="box"][data-d-has-border]';
  var SVG_IMG_SEL = 'img[data-d-component="svg"]';
  var MARK = 'data-card-svg-export';
  var TOOLBAR = 'data-card-svg-export-toolbar';
  var FOOTER = 'data-card-svg-export-footer';
  var HEADING_SEL = 'h1,h2,h3,h4,h5,h6';
  var SECTION_MARK = 'data-card-svg-export-section';
  var MESSAGE_SEL = '[data-response-body], [data-final-response], [data-message-author-role], article, [data-testid^="conversation-turn"]';
  var VERSION = '4.0.0';

  var state = {
    destroyed: false,
    observer: null,
    scheduled: 0,
    timers: [],
    clicks: 0,
    last: null,
    owners: new Map(),
    positions: new Map(),
    sections: new Map()   // 工具栏 → 所属标题（普通 Markdown 区块导出）
  };

  var measureCtx = document.createElement('canvas').getContext('2d');
  var metricCache = new Map();

  function round2(n) { return Math.round(n * 100) / 100; }

  function escXml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) {
    return escXml(s).replace(/"/g, '&quot;');
  }

  // 将现代 CSS 颜色（oklch/lab/color-mix/color(srgb)/变量等）压平为传统 RGB，
  // 避免 Office/SVG 导入器不认识新颜色语法时把背景和文字都回退成黑色。
  var colorCanvas = document.createElement('canvas');
  colorCanvas.width = colorCanvas.height = 1;
  var colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });
  var colorCache = new Map();
  function normalizeCssColor(input) {
    var value = String(input || '').trim();
    if (!value) return null;
    if (colorCache.has(value)) return colorCache.get(value);
    var result = null;
    try {
      if (window.CSS && CSS.supports && !CSS.supports('color', value)) {
        colorCache.set(value, null); return null;
      }
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = '#010203';
      colorCtx.fillStyle = value;
      colorCtx.fillRect(0, 0, 1, 1);
      var d = colorCtx.getImageData(0, 0, 1, 1).data;
      result = { r:d[0], g:d[1], b:d[2], a:d[3]/255 };
    } catch (e) {}
    colorCache.set(value, result);
    return result;
  }

  // 把任意浏览器计算颜色统一序列化为 Office 兼容的 #RRGGBB + opacity。
  function paintAttrs(color, prop) {
    var name = prop || 'fill';
    var c = normalizeCssColor(color);
    if (!c) return ' ' + name + '="#000000"';
    var hex = '#' + [c.r,c.g,c.b].map(function(v){return Math.round(v).toString(16).padStart(2,'0');}).join('');
    var out = ' ' + name + '="' + hex + '"';
    if (c.a < 0.999) out += ' ' + name + '-opacity="' + round2(c.a) + '"';
    return out;
  }

  // ---------- 解析卡片里内嵌的 SVG（data URI 形式的 <img>） ----------

  function decodeSvgSource(img) {
    var src = typeof img==='string'?img:(img.currentSrc || img.getAttribute('src') || '');
    var comma = src.indexOf(',');
    if (comma < 0) return null;
    var meta = src.slice(0, comma);
    var body = src.slice(comma + 1);
    try {
      if (/;base64/i.test(meta)) {
        var bin = atob(body);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder('utf-8').decode(bytes);
      }
      return decodeURIComponent(body);
    } catch (e) {
      return null;
    }
  }

  function prefixEmbeddedIds(svgText, prefix) {
    var ids = new Set();
    var reId = /\bid="([^"]+)"/g;
    var m;
    while ((m = reId.exec(svgText))) ids.add(m[1]);
    if (!ids.size) return svgText;
    var out = svgText;
    ids.forEach(function (id) {
      var safe = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp('id="' + safe + '"', 'g'), 'id="' + prefix + id + '"');
      out = out.replace(new RegExp('url\\(#' + safe + '\\)', 'g'), 'url(#' + prefix + id + ')');
      out = out.replace(new RegExp('href="#' + safe + '"', 'g'), 'href="#' + prefix + id + '"');
    });
    return out;
  }

  // 从 svg 源文本里取出 root 属性和内部内容；返回可嵌入的 <svg> 字符串片段
  function embedSvgMarkup(src, prefix, x, y, w, h) {
    if (!src) return null;
    var d = new DOMParser().parseFromString(src, 'image/svg+xml');
    var root = d.documentElement;
    if (!root || root.localName !== 'svg' || d.querySelector('parsererror')) return null;
    // Never carry scripts or event handlers into the standalone image.
    root.querySelectorAll('script,foreignObject').forEach(function(n){n.remove();});
    [root].concat(Array.from(root.querySelectorAll('*'))).forEach(function(n) {
      Array.from(n.attributes).forEach(function(a){if(/^on/i.test(a.name)) n.removeAttribute(a.name);});
    });
    if (!root.hasAttribute('viewBox')) {
      var sw=parseFloat(root.getAttribute('width')), sh=parseFloat(root.getAttribute('height'));
      if (!(sw>0 && sh>0)) { sw=w; sh=h; }
      root.setAttribute('viewBox','0 0 '+sw+' '+sh);
    }
    root.setAttribute('x',round2(x)); root.setAttribute('y',round2(y));
    root.setAttribute('width',round2(w)); root.setAttribute('height',round2(h));
    if(root.style){root.style.removeProperty('width'); root.style.removeProperty('height');}
    root.removeAttribute('class');
    return prefixEmbeddedIds(new XMLSerializer().serializeToString(root),prefix);
  }

  // ---------- 文本：按 DOM 实际换行/样式转成 <text> ----------

  function getFontMetrics(fontCss, fontSize) {
    if (metricCache.has(fontCss)) return metricCache.get(fontCss);
    var met = { asc: fontSize * 0.8, desc: fontSize * 0.2 };
    try {
      measureCtx.font = fontCss;
      var t = measureCtx.measureText('Hg国');
      var a = t.fontBoundingBoxAscent;
      var d = t.fontBoundingBoxDescent;
      if (a > 0 && d > 0) met = { asc: a, desc: d };
    } catch (e) {}
    metricCache.set(fontCss, met);
    return met;
  }

  var textMeasureRange = document.createRange();

  // 单个文本节点 → 若干行 <text> run：按 Range 逐字符测量真实换行位置
  function measureTextNode(node, origin, out) {
    var raw=node.nodeValue||'', parent=node.parentElement;
    if(!parent || !raw.trim()) return;
    var cs=getComputedStyle(parent);
    if(cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse') return;
    var fs=parseFloat(cs.fontSize); if(!fs || fs<1) return;
    var fw=cs.fontWeight||'400', fstyle=cs.fontStyle||'normal', ff=cs.fontFamily||'sans-serif';
    var fill=cs.color||'#000', fontCss=fstyle+' '+fw+' '+fs+'px '+ff;
    // Resolve code foreground from the browser's computed style. If an unsupported CSS color
    // made it indistinguishable from the code chip background, use a readable dark foreground
    // on light chips or light foreground on dark chips.
    var codeAncestor = parent.closest ? parent.closest('code,pre,[data-d-component="code"]') : null;
    if(codeAncestor) {
      var fg=normalizeCssColor(fill), bgc=normalizeCssColor(getComputedStyle(codeAncestor).backgroundColor);
      if(fg && bgc && bgc.a>0.05) {
        var lum=function(c){return .2126*c.r+.7152*c.g+.0722*c.b;};
        if(Math.abs(lum(fg)-lum(bgc))<55) fill=lum(bgc)>145?'#202124':'#f8f9fa';
      }
    }
    var met=getFontMetrics(fontCss,fs), ratio=met.asc/(met.asc+met.desc);
    var range=textMeasureRange, groups=[], cur=null, missing=false;
    // Measure Unicode code points, preserve actual glyph rectangles and line positions.
    for(var i=0;i<raw.length;) {
      var ch=String.fromCodePoint(raw.codePointAt(i)), next=i+ch.length;
      range.setStart(node,i); range.setEnd(node,next); i=next;
      var cr=Array.from(range.getClientRects()).find(function(r){return r.height>0 && r.width>0.01;});
      if(!cr) {
        if(!/\s/.test(ch)) missing=true;
        continue;
      }
      if(!cur || Math.abs(cr.top-cur.top)>Math.max(1,fs*0.08)) {
        cur={top:cr.top,bottom:cr.bottom,left:cr.left,right:cr.right,text:''}; groups.push(cur);
      }
      // Ignore leading collapsed spaces; position at the actual first glyph.
      if(!cur.text && /\s/.test(ch)) { cur.left=cr.right; continue; }
      cur.text+=ch; cur.right=Math.max(cur.right,cr.right); cur.bottom=Math.max(cur.bottom,cr.bottom);
    }
    var decoration=cs.textDecorationLine||'none';
    // CSS decorations propagate through inline descendants even if not inherited.
    for(var p=parent; p && decoration==='none'; p=p.parentElement) {
      var pcs=getComputedStyle(p);
      decoration=pcs.textDecorationLine||'none';
      if(decoration!=='none'||(p!==parent&&!/^inline|contents/.test(pcs.display))) break;
    }
    var start=out.length;
    function add(text,l,t,r,b,baseline) {
      if(!text.trim())return;
      out.push({text:text,x:round2(l-origin.left),y:round2(baseline-origin.top),
          fontSize:fs,fontWeight:fw,fontStyle:fstyle,fontFamily:ff,fill:fill,textDecoration:decoration,
          left:l,top:t,right:r,bottom:b, letterSpacing:cs.letterSpacing});
    }
    groups.forEach(function(g) {
      var text=g.text.replace(/\s+$/,'');
      if(text) add(text,g.left,g.top,g.right,g.bottom,g.top+(g.bottom-g.top)*ratio);
    });
    var expected=raw.replace(/\s/g,''), got=out.slice(start).map(function(r){return r.text;}).join('').replace(/\s/g,'');
    if(missing||expected!==got) {
      // First try the complete text range, then a real ancestor layout box.
      range.selectNodeContents(node);
      var rr=range.getBoundingClientRect();
      if(!(rr.width>0&&rr.height>0)) {
        for(var e=parent;e;e=e.parentElement) {
          rr=e.getBoundingClientRect();
          if(rr.width>0&&rr.height>0)break;
        }
      }
      var txt=raw.replace(/\s+/g,' ').trim();
      if(rr && rr.width>0 && rr.height>0 && txt) {
        out.splice(start,out.length-start);
        measureCtx.font=fontCss;
        var mw=measureCtx.measureText(txt).width, l=rr.left;
        if(cs.textAlign==='center')l+=(rr.width-mw)/2;
        else if(/^(right|end)$/.test(cs.textAlign))l=rr.right-mw;
        add(txt,l,rr.top,l+mw,rr.bottom,rr.top+Math.min(rr.height,fs*1.2)*ratio);
      }
    }
  }

  function collectTextRuns(container, origin) {
    var runs = [];
    if (!container) return runs;
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) measureTextNode(walker.currentNode, origin, runs);
    return runs;
  }

  // ---------- 合成整卡 SVG ----------

  function deriveBaseName(card) {
    var el = card.previousElementSibling;
    var guard = 0;
    while (el && guard++ < 12) {
      if (el.getAttribute && el.getAttribute('data-d-component') === 'card') break;
      var text = '';
      if (el.matches && el.matches('h1,h2,h3,h4,h5,h6')) text = el.textContent || '';
      else if (el.querySelector) {
        var hd = el.querySelector('h1,h2,h3,h4,h5,h6');
        if (hd) text = hd.textContent || '';
      }
      if (text.trim()) return sanitizeName(text.trim());
      el = el.previousElementSibling;
    }
    var own = (card.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    return sanitizeName(own) || 'chatgpt-card';
  }

  function sanitizeName(s) {
    var out = String(s || '')
      .replace(/[｜|]/g, '-')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    return out || 'chatgpt-card';
  }

  // Render visible DOM to vector primitives. Zero-size/contents wrappers do not stop recursion.
  function transparent(c) {
    if (!c || String(c).trim()==='transparent') return true;
    var parsed = normalizeCssColor(c);
    return !parsed || parsed.a <= 0.001;
  }
  function hiddenNode(el,cs) {
    var tag=el.localName.toLowerCase();
    // KaTeX has two copies: MathML for accessibility and the actual visible HTML.
    if(el.matches('.katex-mathml,.MathJax_Preview,.MJX_Assistive_MathML,mjx-assistive-mml,annotation,annotation-xml,[hidden],.sr-only,.visually-hidden') ||
       /^(script|style|noscript|template|input|textarea|select)$/.test(tag)||(tag==='button'&&!getLink(el)&&el.getAttribute('role')!=='link'))return true;
    if(cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse'||parseFloat(cs.opacity)===0)return true;
    if(cs.clip==='rect(0px, 0px, 0px, 0px)' || /^inset\(50%/.test(cs.clipPath||''))return true;
    return false;
  }
  function runMarkup(run) {
    var font=run.fontFamily, mathFont=/KaTeX|MathJax/i.test(font);
    if(mathFont)font=font+', Cambria Math, Times New Roman, serif';
    var attrs=' x="'+run.x+'" y="'+run.y+'" font-family="'+escAttr(font)+'" font-size="'+round2(run.fontSize)+'" font-weight="'+escAttr(run.fontWeight)+'"';
    if(run.fontStyle&&run.fontStyle!=='normal')attrs+=' font-style="'+escAttr(run.fontStyle)+'"';
    if(run.textDecoration&&run.textDecoration!=='none')attrs+=' text-decoration="'+escAttr(run.textDecoration)+'"';
    if(run.letterSpacing&&run.letterSpacing!=='normal')attrs+=' letter-spacing="'+escAttr(run.letterSpacing)+'"';
    // Math text can depend on a web font unavailable in the standalone file.
    if(mathFont&&run.right-run.left>0.5)attrs+=' textLength="'+round2(run.right-run.left)+'" lengthAdjust="spacingAndGlyphs"';
    return '<text'+attrs+paintAttrs(run.fill)+' xml:space="preserve">'+escXml(run.text)+'</text>';
  }

  // 仅在用户主动导出时读取所选卡片已显示的图片；外站请求不携带登录凭据。
  var imageDataCache = new Map();
  function safeResourceUrl(src) {
    try {
      if(!String(src||'').trim())return null;
      var u=new URL(String(src).trim(),document.baseURI);
      if(u.username||u.password)return null;
      if(u.protocol==='data:')return /^data:image\//i.test(u.href)?u.href:null;
      if(u.protocol==='blob:')return u.origin===location.origin?u.href:null;
      return /^https?:$/.test(u.protocol)?u.href:null;
    }catch(e){return null;}
  }
  function safeLinkUrl(raw,base) {
    if(!raw)return null;
    var value=String(raw).trim();
    // Local anchors of the original chat are not present in an exported card.
    if(!value||value[0]==='#'||/^(javascript|data|vbscript|blob):/i.test(value))return null;
    try{
      var u=new URL(value,base||document.baseURI);
      if(u.username||u.password||! /^(https?:|mailto:|tel:)$/.test(u.protocol))return null;
      return u.href;
    }catch(e){return null;}
  }
  function getLink(el) {
    if(!el||!el.getAttribute)return null;
    var role=el.getAttribute('role'), comp=el.getAttribute('data-d-component');
    var likely=el.localName==='a'||role==='link'||comp==='link'||comp==='pressable'||comp==='entity'||el.hasAttribute('data-href')||el.hasAttribute('data-url')||el.hasAttribute('data-link-url')||el.hasAttribute('data-target-url')||el.hasAttribute('data-source-url');
    if(!likely)return null;
    for(var k of ['href','xlink:href','data-href','data-url','data-link-url','data-target-url','data-source-url']) {
      var raw=el.getAttribute(k);
      if(!raw)continue;
      // Non-anchor data fields must be explicit URLs, not opaque IDs.
      if(k.startsWith('data-')&&!/^(https?:\/\/|mailto:|tel:|\/[^/])/i.test(raw.trim()))continue;
      var link=safeLinkUrl(raw); if(link)return link;
    }
    var label=(el.textContent||'').trim();
    if(!/^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(label))label=(el.getAttribute('aria-label')||'').trim();
    return /^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(label)?safeLinkUrl(label):null;
  }
  function imageSource(el) {
    var candidates=[el.currentSrc,el.getAttribute('src'),el.getAttribute('data-src'),el.getAttribute('data-original'),el.getAttribute('data-lazy-src')];
    // Actual loaded image takes precedence over a lazy-load placeholder.
    if(!el.naturalWidth||el.naturalWidth<=2||!el.complete) candidates=[candidates[2],candidates[3],candidates[4],candidates[0],candidates[1]];
    return candidates.map(safeResourceUrl).find(Boolean)||null;
  }
  function blobData(blob) {
    return new Promise(function(resolve,reject){
      var f=new FileReader(); f.onload=function(){resolve(f.result);};f.onerror=reject;f.readAsDataURL(blob);
    });
  }
  function canvasImage(el) {
    try {
      var w=el.naturalWidth||el.width,h=el.naturalHeight||el.height;
      if(!(w>0&&h>0))return null;
      var scale=Math.min(1,4096/Math.max(w,h),Math.sqrt(16000000/(w*h)));
      var c=document.createElement('canvas');c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));
      c.getContext('2d').drawImage(el,0,0,c.width,c.height);
      var d=c.toDataURL('image/png');return /^data:image\/png;base64,.+/.test(d)?d:null;
    }catch(e){return null;} // tainted canvas: fall back to image bytes.
  }
  async function officeImage(data) {
    // PNG/JPEG are the most reliable for Office. Modern formats are decoded once into a PNG.
    if(/^data:image\/(png|jpeg|jpg);/i.test(data))return data;
    var img=new Image();
    await new Promise(function(resolve,reject){
      var timer=setTimeout(function(){reject(new Error('图片解码超时'));},10000);
      img.onload=function(){clearTimeout(timer);resolve();};img.onerror=function(){clearTimeout(timer);reject(new Error('图片解码失败'));};img.src=data;
    });
    return canvasImage(img);
  }
  async function checkedImageBlob(b) {
    if(!b||!b.size||b.size>25*1024*1024)throw Error('图片为空或超过 25 MB');
    var a=new Uint8Array(await b.slice(0,1024).arrayBuffer()), t=new TextDecoder().decode(a), mime='';
    if(a[0]===137&&t.slice(1,4)==='PNG')mime='image/png';
    else if(a[0]===255&&a[1]===216&&a[2]===255)mime='image/jpeg';
    else if(t.startsWith('GIF87a')||t.startsWith('GIF89a'))mime='image/gif';
    else if(t.startsWith('RIFF')&&t.slice(8,12)==='WEBP')mime='image/webp';
    else if(t.slice(4,8)==='ftyp'&&/avif|avis/.test(t.slice(8,32)))mime='image/avif';
    else if(/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(t))mime='image/svg+xml';
    else if(/^image\/(bmp|x-icon|vnd.microsoft.icon|tiff)$/i.test(b.type))mime=b.type;
    if(!mime)throw Error('响应不是可识别的图片');
    return b.type===mime?b:new Blob([b],{type:mime});
  }
  async function publicImageBlob(url) {
    var ctrl=new AbortController(), t=setTimeout(function(){ctrl.abort();},12000);
    try {
      var res=await fetch(url,{mode:'cors',credentials:new URL(url).origin===location.origin?'same-origin':'omit',cache:'force-cache',signal:ctrl.signal});
      if(!res.ok)throw Error('HTTP '+res.status);
      var blob=await res.blob();
      return await checkedImageBlob(blob);
    }finally{clearTimeout(t);}
  }
  function gmImageBlob(url) {
    // Tampermonkey 的显式授权请求用于公开图片；不转发 Cookie，不访问图像以外的 URL。
    return new Promise(function(resolve,reject){
      if(typeof GM_xmlhttpRequest!=='function'||!/^https?:\/\//i.test(url)){reject(Error('无备用图片读取权限'));return;}
      GM_xmlhttpRequest({method:'GET',url:url,anonymous:true,withCredentials:false,responseType:'blob',timeout:15000,
        onload:function(r){
          var b=r.response;
          if(r.status>=200&&r.status<300&&b&&b.size>0&&b.size<=25*1024*1024)checkedImageBlob(b).then(resolve,reject);
          else reject(Error('备用图片读取失败'));
        },onerror:reject,ontimeout:reject,onabort:reject});
    });
  }
  async function imageAsDataUri(raw,el) {
    var url=safeResourceUrl(raw);
    if(!url)return null;
    if(imageDataCache.has(url))return imageDataCache.get(url);
    var promise=(async function(){
      // PNG/JPEG embedded data never needs network. SVG stays vector if possible.
      if(/^data:image\/(png|jpeg|jpg|svg\+xml)[;,]/i.test(url))return url;
      if(/^data:image\//i.test(url))return await officeImage(url);
      // Use the already rendered image if the browser allows reading its pixels.
      // Fetch first for SVG so vector content is never deliberately rasterized.
      if(el && !/\.svg(?:[?#]|$)/i.test(url)) {
        var existing=canvasImage(el);
        // For unknown URL extensions, fetch bytes first to retain original SVG/JPEG.
        if(existing && /\.(?:png|jpe?g|webp|avif|gif)(?:[?#]|$)/i.test(url))return existing;
      }
      var b;
      try{b=await publicImageBlob(url);}catch(e){
        if(el){var local=canvasImage(el);if(local)return local;}
        try{b=await gmImageBlob(url);}catch(e2){return null;}
      }
      var data=await blobData(b);
      if(/^data:image\/svg\+xml/i.test(data))return data;
      return await officeImage(data);
    })().catch(function(){return null;});
    imageDataCache.set(url,promise);
    var v=await promise;if(!v)imageDataCache.delete(url);return v;
  }
  function imageMarkup(src,r,origin,index,preserve) {
    var x=round2(r.left-origin.left),y=round2(r.top-origin.top),w=round2(r.width),h=round2(r.height);
    return '<image x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" xlink:href="'+escAttr(src)+'" preserveAspectRatio="'+(preserve||'xMidYMid meet')+'"/>';
  }
  function bgSource(css) {
    var m=String(css||'').match(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/i);
    return m ? safeResourceUrl(m[1]||m[2]||m[3]) : null;
  }
  function fitMode(cs) {
    if(cs.objectFit==='fill')return 'none';
    var x=/^0%|^left/.test(cs.objectPosition||'')?'Min':/^100%|^right/.test(cs.objectPosition||'')?'Max':'Mid';
    var y=/\s(?:0%|top)$/.test(cs.objectPosition||'')?'Min':/\s(?:100%|bottom)$/.test(cs.objectPosition||'')?'Max':'Mid';
    return 'x'+x+'Y'+y+(cs.objectFit==='cover'?' slice':' meet');
  }
  function urlLabel(url) { try{return new URL(url).hostname||'图片';}catch(e){return '图片';} }

  async function renderDom(roots, origin, allowed) {
    var parts=[], defs=[], svgCount=0,textCount=0,embedIndex=0,warnings=[], visited=new Set(), links=[], unknownLinks=0, imageCount=0, failedImages=0;
    var bounds={left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
    function grow(r) {
      if(!r||!isFinite(r.left)||!isFinite(r.top)||!isFinite(r.right)||!isFinite(r.bottom))return;
      bounds.left=Math.min(bounds.left,r.left);bounds.top=Math.min(bounds.top,r.top);
      bounds.right=Math.max(bounds.right,r.right);bounds.bottom=Math.max(bounds.bottom,r.bottom);
    }
    function rect(x,y,w,h,color,extra) {
      if(!(w>0&&h>0)||transparent(color))return;
      parts.push('<rect x="'+round2(x-origin.left)+'" y="'+round2(y-origin.top)+'" width="'+round2(w)+'" height="'+round2(h)+'"'+paintAttrs(color)+(extra||'')+'/>');
    }
    function shape(el,r,cs) {
      if(r.width<=0||r.height<=0)return;
      // Divider is a line, not the full padded element. Paint only once.
      if(el.matches('[data-d-component="divider"],hr')) {
        var ps=getComputedStyle(el,'::before'), ps2=getComputedStyle(el,'::after');
        var size=parseFloat(cs.getPropertyValue('--divider-size'))||parseFloat(cs.borderTopWidth)||parseFloat(cs.borderBottomWidth)||1;
        var col=cs.getPropertyValue('--divider-color').trim()||cs.borderTopColor;
        if(/var\(/.test(col)||transparent(col))col=!transparent(ps.backgroundColor)?ps.backgroundColor:(!transparent(ps2.backgroundColor)?ps2.backgroundColor:(!transparent(cs.backgroundColor)?cs.backgroundColor:cs.color));
        size=Math.min(Math.max(0.5,size),3);
        rect(r.left,r.top+(r.height-size)/2,r.width,size,col); grow(r);return;
      }
      var b=['Top','Right','Bottom','Left'].map(function(side){
        var width=parseFloat(cs['border'+side+'Width'])||0,style=cs['border'+side+'Style'],color=cs['border'+side+'Color'];
        return {w:style==='none'||style==='hidden'?0:width,c:color,style:style};
      });
      var rx=Math.max(0,parseFloat(cs.borderTopLeftRadius)||0), bg=cs.backgroundColor;
      // Inline code/pre 的背景常由 CSS 变量或现代颜色函数提供；统一在此转成 RGB，
      // 并保留圆角/边框，避免 SVG/PowerPoint 中出现黑底黑字。
      var isCode = el.localName==='code' || el.localName==='pre' || el.matches('[data-d-component="code"]');
      if (isCode && !transparent(bg)) {
        var codeRx = Math.max(rx, 2);
        rect(r.left,r.top,r.width,r.height,bg,' rx="'+round2(codeRx)+'"');
        if (b.some(function(v){return v.w>0;})) {
          var cw=Math.max(b[0].w,b[1].w,b[2].w,b[3].w);
          if(cw>0) parts.push('<rect x="'+round2(r.left-origin.left+cw/2)+'" y="'+round2(r.top-origin.top+cw/2)+'" width="'+round2(Math.max(0,r.width-cw))+'" height="'+round2(Math.max(0,r.height-cw))+'" fill="none" stroke="'+(normalizeCssColor(b[0].c)?('#'+[normalizeCssColor(b[0].c).r,normalizeCssColor(b[0].c).g,normalizeCssColor(b[0].c).b].map(function(v){return Math.round(v).toString(16).padStart(2,'0');}).join('')):'#888888')+'" stroke-width="'+round2(cw)+'" rx="'+round2(codeRx)+'"/>');
        }
        grow(r);
        return;
      }
      var uniform=b[0].w>0 && b.every(function(v){return Math.abs(v.w-b[0].w)<0.05&&v.c===b[0].c&&v.style===b[0].style;});
      if(uniform) {
        var sw=b[0].w, extra=' rx="'+round2(Math.max(0,rx-sw/2))+'"'+paintAttrs(b[0].c,'stroke')+' stroke-width="'+round2(sw)+'"';
        if(b[0].style==='dashed')extra+=' stroke-dasharray="'+round2(sw*4)+' '+round2(sw*3)+'"';
        parts.push('<rect x="'+round2(r.left-origin.left+sw/2)+'" y="'+round2(r.top-origin.top+sw/2)+'" width="'+round2(Math.max(0,r.width-sw))+'" height="'+round2(Math.max(0,r.height-sw))+'"'+(transparent(bg)?' fill="none"':paintAttrs(bg))+extra+'/>');
      } else {
        if(!transparent(bg))rect(r.left,r.top,r.width,r.height,bg,rx?' rx="'+round2(rx)+'"':'');
        // Per-side borders are crucial for KaTeX fraction bars and underlines.
        rect(r.left,r.top,r.width,b[0].w,b[0].c);
        rect(r.right-b[1].w,r.top,b[1].w,r.height,b[1].c);
        rect(r.left,r.bottom-b[2].w,r.width,b[2].w,b[2].c);
        rect(r.left,r.top,b[3].w,r.height,b[3].c);
      }
      if(uniform||!transparent(bg)||b.some(function(v){return v.w>0;}))grow(r);
    }
    // Office 对 SVG marker-end / marker-start 的兼容性不稳定：将常见箭头 marker
    // 转成普通实心 path。这样在 PPT 中显示和“转换为形状”后都不依赖 marker 引擎。
    function expandSvgMarkers(liveRoot, cloneRoot) {
      var liveNodes=[liveRoot].concat(Array.from(liveRoot.querySelectorAll('*')));
      var cloneNodes=[cloneRoot].concat(Array.from(cloneRoot.querySelectorAll('*')));
      var rootCTM=null, invRoot=null;
      try { rootCTM=liveRoot.getScreenCTM(); if(rootCTM) invRoot=rootCTM.inverse(); } catch(e) {}
      if(!invRoot) return;
      function markerId(value) { var m=String(value||'').match(/url\(\s*["']?#([^\s)"']+)["']?\s*\)/i); return m?m[1]:null; }
      function pointInRoot(node, distance) {
        var pt=node.getPointAtLength(distance), m=node.getScreenCTM();
        if(!m) return null;
        var q=liveRoot.createSVGPoint(); q.x=pt.x; q.y=pt.y;
        return q.matrixTransform(m).matrixTransform(invRoot);
      }
      function addHead(node, cloneNode, side, marker) {
        if(typeof node.getTotalLength!=='function') return false;
        var len=node.getTotalLength(); if(!(len>0)) return false;
        var eps=Math.min(Math.max(len*0.002,0.5),Math.max(len,0.5));
        var tip,near;
        if(side==='end'){ tip=pointInRoot(node,len); near=pointInRoot(node,Math.max(0,len-eps)); }
        else { tip=pointInRoot(node,0); near=pointInRoot(node,Math.min(len,eps)); }
        if(!tip||!near) return false;
        var dx=tip.x-near.x,dy=tip.y-near.y,mag=Math.hypot(dx,dy); if(mag<0.001)return false;
        dx/=mag; dy/=mag;
        var cs=getComputedStyle(node), sw=parseFloat(cs.strokeWidth)||1.5;
        var units=marker.getAttribute('markerUnits')==='userSpaceOnUse'?1:sw;
        var mw=parseFloat(marker.getAttribute('markerWidth'))||3, mh=parseFloat(marker.getAttribute('markerHeight'))||3;
        var length=Math.max(4,mw*units), breadth=Math.max(4,mh*units);
        // 对常见 10×10 箭头 marker，生成饱满、独立的实心三角箭头头部。
        var bx=tip.x-dx*length, by=tip.y-dy*length, px=-dy*breadth*0.5, py=dx*breadth*0.5;
        var markerChild=marker.querySelector('path,polygon,polyline');
        var fill='';
        try { if(markerChild) fill=getComputedStyle(markerChild).fill; } catch(e) {}
        if(!fill||fill==='none'||fill==='context-stroke') fill=cs.stroke||'#334155';
        if(fill==='context-fill') fill=cs.fill||cs.stroke||'#334155';
        var poly=cloneRoot.ownerDocument.createElementNS('http://www.w3.org/2000/svg','path');
        poly.setAttribute('d','M '+round2(tip.x)+' '+round2(tip.y)+' L '+round2(bx+px)+' '+round2(by+py)+' L '+round2(bx-px)+' '+round2(by-py)+' Z');
        poly.setAttribute('fill',fill); poly.setAttribute('stroke','none');
        var opacity=parseFloat(cs.opacity); if(isFinite(opacity)&&opacity<1)poly.setAttribute('opacity',String(opacity));
        cloneRoot.appendChild(poly); return true;
      }
      for(var i=0;i<liveNodes.length;i++){
        var node=liveNodes[i], copy=cloneNodes[i]; if(!copy||!node||!node.localName)continue;
        var cs; try{cs=getComputedStyle(node);}catch(e){continue;}
        ['start','end'].forEach(function(side){
          var prop='marker-'+side, raw=node.getAttribute(prop)||cs.getPropertyValue(prop), id=markerId(raw);
          if(!id)return;
          var marker=null;
          Array.from(liveRoot.querySelectorAll('marker')).some(function(m){if(m.id===id){marker=m;return true;}return false;});
          if(marker && addHead(node,copy,side,marker)) {
            copy.removeAttribute(prop);
            if(copy.style)copy.style.removeProperty(prop);
          }
        });
      }
    }

    function icon(el,r) {
      var clone=el.cloneNode(true), live=[el].concat(Array.from(el.querySelectorAll('*'))), copy=[clone].concat(Array.from(clone.querySelectorAll('*')));
      for(var i=0;i<live.length;i++) {
        var cs=getComputedStyle(live[i]), c=copy[i];
        c.removeAttribute('class');
        // The host's CSS classes are unavailable outside the page. Keep authored geometry/transform style on descendants.
        if(i===0)c.removeAttribute('style');
        Array.from(c.attributes).forEach(function(a){if(/^on/i.test(a.name))c.removeAttribute(a.name);});
        // Keep real inherited color and CSS geometry-independent presentation properties.
        ['fill','stroke','stroke-width','stroke-linecap','stroke-linejoin','stroke-dasharray','fill-rule','clip-rule','fill-opacity','stroke-opacity','opacity','color','font-family','font-size','font-style','font-weight','text-anchor','dominant-baseline'].forEach(function(k){
          var v=cs.getPropertyValue(k);
          if(v && !/^url\(/.test(v)){c.setAttribute(k,v); if(c.style && c.style.getPropertyValue(k))c.style.setProperty(k,v);}
        });
      }
      expandSvgMarkers(el,clone);
      clone.querySelectorAll('script,foreignObject').forEach(function(n){n.remove();});
      clone.setAttribute('xmlns','http://www.w3.org/2000/svg');
      var val=embedSvgMarkup(new XMLSerializer().serializeToString(clone),'i'+(embedIndex++)+'-',r.left-origin.left,r.top-origin.top,r.width,r.height);
      if(val){parts.push(val);svgCount++;grow(r);}else warnings.push('内联 SVG 解析失败');
    }
    function marker(el,r,cs) {
      if(el.localName!=='li'||cs.display!=='list-item'||cs.listStyleType==='none')return;
      var ms=getComputedStyle(el,'::marker'), fs=parseFloat(ms.fontSize)||parseFloat(cs.fontSize)||14;
      var content=el.querySelector('[data-d-list-item-content]')||el.firstElementChild||el;
      var cr=content.getBoundingClientRect(), x=cr.left-origin.left-fs*0.7;
      var y=cr.top-origin.top+fs*0.85, color=ms.color||cs.color;
      if(/^(disc|circle|square)$/.test(cs.listStyleType)) {
        var rad=Math.max(1.3,fs*.1);
        if(cs.listStyleType==='square')rect(x+origin.left-rad,y+origin.top-fs*.32-rad,rad*2,rad*2,color);
        else parts.push('<circle cx="'+round2(x)+'" cy="'+round2(y-fs*.32)+'" r="'+round2(rad)+'"'+(cs.listStyleType==='circle'?' fill="none"'+paintAttrs(color,'stroke'):paintAttrs(color))+'/>');
      } else {
        var list=el.parentElement, len=Array.from(list.children).filter(function(n){return n.localName==='li';}).indexOf(el), start=parseInt(list.getAttribute('start')||'1',10)||1;
        var val=el.hasAttribute('value')?parseInt(el.getAttribute('value'),10):start+len;
        parts.push('<text x="'+round2(x)+'" y="'+round2(y)+'" font-size="'+fs+'" text-anchor="end"'+paintAttrs(color)+'>'+escXml(String(val)+'.')+'</text>');
      }
    }
    async function addImage(src,el,r,cs,preserve) {
      var data=await imageAsDataUri(src,el), id='imgclip'+(embedIndex++);
      if(!data){
        failedImages++;warnings.push('图片未能嵌入：'+urlLabel(src));
        // Never leave a network-only image in an allegedly self-contained export.
        rect(r.left,r.top,r.width,r.height,'#f2f2f2');
        parts.push('<text x="'+round2(r.left-origin.left+r.width/2)+'" y="'+round2(r.top-origin.top+r.height/2)+'" text-anchor="middle" font-size="12" fill="#777">图片未能嵌入</text>');
        grow(r);return;
      }
      var mark;
      if(/^data:image\/svg\+xml/i.test(data)) {
        mark=embedSvgMarkup(decodeSvgSource(data),'p'+(embedIndex++)+'-',r.left-origin.left,r.top-origin.top,r.width,r.height);
        if(mark) {
          // Apply display fit to the nested SVG viewport.
          var d=new DOMParser().parseFromString(mark,'image/svg+xml');
          d.documentElement.setAttribute('preserveAspectRatio',preserve);
          mark=new XMLSerializer().serializeToString(d.documentElement);
        }
      }
      if(!mark) {
        // Some Office readers cannot render SVG-as-image; use PNG instead if parsing failed.
        if(/^data:image\/svg\+xml/i.test(data))data=await officeImage(data).catch(function(){return null;});
        if(!data){failedImages++;warnings.push('SVG 图片解析失败：'+urlLabel(src));return;}
        mark=imageMarkup(data,r,origin,embedIndex,preserve);
      }
      var radius=parseFloat(cs.borderTopLeftRadius)||0;
      // Use clipping, not materializing the full card as pixels.
      if(radius>0){
        defs.push('<clipPath id="'+id+'"><rect x="'+round2(r.left-origin.left)+'" y="'+round2(r.top-origin.top)+'" width="'+round2(r.width)+'" height="'+round2(r.height)+'" rx="'+round2(Math.min(radius,r.width/2,r.height/2))+'"/></clipPath>');
        mark='<g clip-path="url(#'+id+')">'+mark+'</g>';
      }
      parts.push(mark);svgCount++;imageCount++;grow(r);
    }
    function linkRects(el,r) {
      var rs=Array.from(el.getClientRects?el.getClientRects():[]).filter(function(q){return q.width>.1&&q.height>.1;});
      if(!rs.length&&r.width>.1&&r.height>.1)rs=[r];
      if(!rs.length&&el.querySelectorAll)rs=Array.from(el.querySelectorAll('img,svg,span')).map(function(e){return e.getBoundingClientRect();}).filter(function(q){return q.width>.1&&q.height>.1;}).slice(0,20);
      return rs;
    }
    async function visit(el) {
      if(!el||el.nodeType!==1||visited.has(el)||(allowed&&!allowed.has(el))||el.hasAttribute(TOOLBAR))return;
      visited.add(el);
      var cs=getComputedStyle(el),tag=el.localName.toLowerCase();
      if(hiddenNode(el,cs))return;
      var r=el.getBoundingClientRect(),hasBox=r.width>0.01&&r.height>0.01;
      var anchorStart=parts.length, href=getLink(el);
      var unresolved=!href&&(el.getAttribute('role')==='link'||el.getAttribute('data-d-component')==='link'||(el.localName==='a'&&el.hasAttribute('href')));
      if(unresolved){unknownLinks++;warnings.push('有链接未公开可导出的地址：'+(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,60));}
      if(hasBox&&tag==='svg')icon(el,r);
      else if(tag==='img'){
        if(hasBox)await addImage(imageSource(el),el,r,cs,fitMode(cs));
      }else if(hasBox&&tag==='canvas'){
        var data=canvasImage(el);
        if(data){parts.push(imageMarkup(data,r,origin,embedIndex++,'none'));svgCount++;imageCount++;grow(r);}
        else{failedImages++;warnings.push('Canvas 图片无法读取');}
      }else{
        if(hasBox){
          shape(el,r,cs);marker(el,r,cs);
          var bg=bgSource(cs.backgroundImage);
          if(bg)await addImage(bg,null,r,cs,/contain/.test(cs.backgroundSize)?'xMidYMid meet':'xMidYMid slice');
          if(tag==='mfrac'&&el.children.length>=2){
            var num=el.children[0].getBoundingClientRect(),den=el.children[1].getBoundingClientRect();
            var thickness=el.getAttribute('linethickness')==='0'?0:Math.max(.7,parseFloat(cs.fontSize)*.055);
            if(thickness>0)rect(r.left,(num.bottom+den.top-thickness)/2,r.width,thickness,cs.color);
          }
        }
        if(!el.matches('[data-d-component="divider"],hr')){
          for(var ni=0;ni<el.childNodes.length;ni++){
            var n=el.childNodes[ni];
            if(n.nodeType===1)await visit(n);
            else if(n.nodeType===3&&n.nodeValue&&n.nodeValue.trim()){
              var runs=[];measureTextNode(n,origin,runs);
              runs.forEach(function(run){parts.push(runMarkup(run));textCount++;grow(run);});
              if(!runs.length)warnings.push('无法定位文字：'+n.nodeValue.trim().slice(0,40));
            }
          }
        }
      }
      if(href&&parts.length>anchorStart){
        var label=(el.textContent||el.getAttribute('aria-label')||el.getAttribute('title')||href).trim().slice(0,180),rs=linkRects(el,r);
        links.push({href:href,label:label,rects:rs.map(function(q){return {x:q.left-origin.left,y:q.top-origin.top,w:q.width,h:q.height};})});
        var linked=parts.splice(anchorStart).join('');
        // Avoid nested anchors when child already has its own independent explicit link.
        if(/<a\s/i.test(linked))parts.push(linked);
        else parts.push('<a xlink:href="'+escAttr(href)+'" href="'+escAttr(href)+'" target="_blank" rel="noopener noreferrer">'+linked+'</a>');
      }
    }
    for (var ri=0; ri<roots.length; ri++) await visit(roots[ri]);

    return {markup:(defs.length?'<defs>'+defs.join('')+'</defs>':'')+parts.join(''),svgCount:svgCount,textCount:textCount,warnings:warnings,bounds:bounds,links:links,imageCount:imageCount,failedImages:failedImages,unknownLinks:unknownLinks};
  }

  function svgDocument(w,h,content,font) {
    var svg='<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="'+round2(w)+'" height="'+round2(h)+'" viewBox="0 0 '+round2(w)+' '+round2(h)+'" font-family="'+escAttr(font||'sans-serif')+'">'+content+'</svg>';
    var doc=new DOMParser().parseFromString(svg,'image/svg+xml');
    if(doc.querySelector('parsererror'))throw new Error('合成 SVG 格式无效');
    return svg;
  }

  async function finalizePack(pack,out,dx,dy) {
    var d=new DOMParser().parseFromString(pack.svg,'image/svg+xml');
    var nodes=Array.from(d.querySelectorAll('image'));
    for(var node of nodes){
      var ref=node.getAttribute('href')||node.getAttributeNS('http://www.w3.org/1999/xlink','href')||node.getAttribute('xlink:href');
      if(/^data:image\/(png|jpeg|jpg);/i.test(ref||''))continue;
      var dat=await imageAsDataUri(ref);
      if(dat&&/^data:image\/svg\+xml/i.test(dat))dat=await officeImage(dat).catch(function(){return null;});
      if(dat){node.removeAttribute('href');node.setAttributeNS('http://www.w3.org/1999/xlink','xlink:href',dat);}
      else {node.remove();out.failedImages++;out.warnings.push('SVG 内部图片未能嵌入：'+urlLabel(ref));}
    }
    Array.from(d.querySelectorAll('script,foreignObject,animate,animateMotion,animateTransform,set,iframe')).forEach(function(n){n.remove();});
    Array.from(d.querySelectorAll('*')).forEach(function(n){
      Array.from(n.attributes).forEach(function(a){
        if(/^on/i.test(a.localName)||((a.localName==='href'||a.localName==='src')&&n.localName!=='a'&&n.localName!=='image'&&!a.value.startsWith('#')))n.removeAttributeNode(a);
        else if(/url\(/i.test(a.value)){var clean=a.value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi,function(m,q,v){return v.trim().startsWith('#')?m:'none';});if(clean!==a.value)n.setAttribute(a.name,clean);}
      });
      if(n.localName==='style'&&/@import|url\(\s*['"]?(?:https?:|\/\/|data:|blob:)/i.test(n.textContent))n.remove();
    });
    // Explicit links are safe URLs only; local fragment anchors authored inside SVG may be kept.
    Array.from(d.querySelectorAll('a')).forEach(function(a){
      var raw=a.getAttribute('href')||a.getAttributeNS('http://www.w3.org/1999/xlink','href')||a.getAttribute('xlink:href');
      var href=safeLinkUrl(raw);
      if(!href){
        if(raw&&raw[0]==='#')return;
        while(a.firstChild)a.parentNode.insertBefore(a.firstChild,a);a.remove();return;
      }
      a.setAttribute('href',href);a.setAttributeNS('http://www.w3.org/1999/xlink','xlink:href',href);
      if(!out.links.some(function(l){return l.href===href;}))out.links.push({href:href,label:(a.textContent||href).slice(0,180),rects:[]});
    });
    pack.svg=new XMLSerializer().serializeToString(d.documentElement);
    pack.links=out.links.map(function(l){return {href:l.href,label:l.label,rects:l.rects.map(function(r){return {x:r.x+dx,y:r.y+dy,w:r.w,h:r.h};})};});
    pack.imageCount=out.imageCount;pack.embeddedRasterCount=d.querySelectorAll('image').length;
    pack.failedImages=out.failedImages;pack.unknownLinks=out.unknownLinks;
    return pack;
  }
  function reportText(pack){
    return '图片 '+pack.imageCount+'（内嵌位图 '+pack.embeddedRasterCount+'），链接 '+pack.links.length+
      (pack.failedImages?'，图片读取失败 '+pack.failedImages:'')+(pack.unknownLinks?'，无公开地址的链接 '+pack.unknownLinks:'');
  }
  async function buildCardSvg(card) {
    var r=card.getBoundingClientRect(), cs=getComputedStyle(card);
    if(!(r.width>0&&r.height>0))throw new Error('卡片尚未显示');
    var out=await renderDom([card],r); mergeDomLinks(out, [card], r);
    if(!out.svgCount&&!out.textCount&&!out.failedImages)throw new Error('没有可导出的文字或矢量图形');
    var W=Math.ceil(r.width), H=Math.ceil(r.height), b=out.bounds;
    var base=deriveBaseName(card);
    var bg=transparent(cs.backgroundColor)?getComputedStyle(document.body).backgroundColor:cs.backgroundColor;
    if(transparent(bg))bg='#ffffff';
    var content='<rect width="'+W+'" height="'+H+'"'+paintAttrs(bg)+' rx="'+round2(parseFloat(cs.borderTopLeftRadius)||0)+'"/>'+out.markup;
    return await finalizePack({svg:svgDocument(W,H,content,cs.fontFamily),filename:base+'-整卡.svg',baseName:base,width:W,height:H,svgCount:out.svgCount,textCount:out.textCount,warnings:out.warnings},out,0,0);
  }

  // ---------- 普通 Markdown 区块（标题 + 段落 + 表格）导出 ----------

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, MATH: 1, SELECT: 1, TEXTAREA: 1, INPUT: 1 };

  function headingLevel(el) {
    var m = /^H([1-6])$/.exec((el && el.tagName) || '');
    return m ? parseInt(m[1], 10) : 0;
  }

  // 标题所在的「一条回复」范围：最近的回复容器（找不到就退回父节点）
  function messageRoot(node) {
    var el = node.parentElement;
    while (el && el !== document.body) {
      if (el.matches && el.matches(MESSAGE_SEL)) return el;
      el = el.parentElement;
    }
    return node.parentElement || document.body;
  }

  // 以标题为起点，按文档顺序收集该节内的所有元素；
  // 遇到下一个同级或更高级标题、或走出回复容器时停止。
  function collectSectionElements(heading) {
    var level = headingLevel(heading) || 2;
    var root = messageRoot(heading);
    var acc = [];
    var st = { started: false, stop: false };

    function visit(el) {
      if (st.stop) return;
      if (el === heading) st.started = true;
      if (st.started && el !== heading) {
        var lv = headingLevel(el);
        if (lv && lv >= 2 && lv <= level) { st.stop = true; return; }
        if (SKIP_TAGS[el.tagName] && el.tagName !== 'MATH' && !(el.tagName==='BUTTON'&&(getLink(el)||el.getAttribute('role')==='link'))) return;
        if (el.hasAttribute && el.hasAttribute(TOOLBAR)) return;
        if ((el.getAttribute && el.getAttribute('role')) === 'button' && !getLink(el)) return;
      }
      if (st.started) acc.push(el);
      var kids = el.children;
      for (var i = 0; i < kids.length; i++) {
        visit(kids[i]);
        if (st.stop) return;
      }
    }
    visit(root);
    return acc;
  }

  // 概览一个小节：是否含表格 / 图形 / 智能卡片
  function sectionProfile(heading) {
    var els = collectSectionElements(heading);
    var prof = { table: 0, img: 0, card: 0, count: els.length };
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var tag = el.tagName;
      if (tag === 'TABLE') prof.table++;
      else if (tag === 'IMG' || tag === 'CANVAS' || getLink(el)) prof.img++;
      else if (tag.toLowerCase() === 'svg') prof.img++;
      if (el.matches && el.matches(CARD_SEL)) prof.card++;
      else if (el.closest && el.closest(CARD_SEL)) prof.card++;
    }
    return prof;
  }


  // Supplement link discovery from the live DOM. ChatGPT sometimes nests real
  // anchors inside popover-trigger/pressable wrappers, so SVG traversal alone can
  // miss their hit boxes even when the original HTML contains valid href values.
  function mergeDomLinks(out, roots, origin) {
    if (!out.links) out.links = [];
    var nodes = [], seenNodes = new Set();
    function addRoot(root) {
      if (!root || root.nodeType !== 1) return;
      var selector = 'a[href], [role="link"][href], [data-d-component="link"][href], [data-href], [data-url], [data-link-url], [data-target-url], [data-source-url]';
      if (root.matches && root.matches(selector) && !root.hasAttribute(TOOLBAR)) {
        if (!seenNodes.has(root)) { seenNodes.add(root); nodes.push(root); }
      }
      if (root.querySelectorAll) {
        root.querySelectorAll(selector).forEach(function (node) {
          if (!node.hasAttribute(TOOLBAR) && !seenNodes.has(node)) {
            seenNodes.add(node); nodes.push(node);
          }
        });
      }
    }
    (Array.isArray(roots) ? roots : [roots]).forEach(addRoot);

    nodes.forEach(function (node) {
      var href = getLink(node);
      if (!href) return;
      var label = (node.textContent || node.getAttribute('aria-label') ||
        node.getAttribute('title') || href).replace(/\s+/g, ' ').trim().slice(0, 180);
      var rects = Array.from(node.getClientRects ? node.getClientRects() : [])
        .filter(function (r) { return r.width > 0.5 && r.height > 0.5; });
      if (!rects.length && node.getBoundingClientRect) {
        var r = node.getBoundingClientRect();
        if (r.width > 0.5 && r.height > 0.5) rects = [r];
      }
      var entry = out.links.find(function (item) { return item.href === href; });
      if (!entry) {
        entry = { href: href, label: label || href, rects: [] };
        out.links.push(entry);
      }
      rects.forEach(function (r) {
        var item = {
          x: r.left - origin.left,
          y: r.top - origin.top,
          w: r.width,
          h: r.height
        };
        var duplicate = entry.rects.some(function (old) {
          return Math.abs(old.x-item.x)<1 && Math.abs(old.y-item.y)<1 &&
                 Math.abs(old.w-item.w)<1 && Math.abs(old.h-item.h)<1;
        });
        if (!duplicate) entry.rects.push(item);
      });
    });
  }

  async function buildSectionSvg(heading) {
    var els=collectSectionElements(heading), allowed=new Set(els);
    var roots=els.filter(function(e){return !allowed.has(e.parentElement);});
    var out=await renderDom(roots,{left:0,top:0},allowed); mergeDomLinks(out, roots, {left:0,top:0}); var b=out.bounds;
    if(!out.textCount&&!out.svgCount&&!out.failedImages)throw new Error('该区块没有可导出的内容');
    var pad=12,W=Math.ceil(b.right-b.left+pad*2),H=Math.ceil(b.bottom-b.top+pad*2);
    var bg=getComputedStyle(document.body).backgroundColor;if(transparent(bg))bg='#fff';
    var content='<rect width="'+W+'" height="'+H+'" rx="12"'+paintAttrs(bg)+'/><g transform="translate('+round2(pad-b.left)+','+round2(pad-b.top)+')">'+out.markup+'</g>';
    var base=sanitizeName(heading.textContent.trim().slice(0,40));
    return await finalizePack({svg:svgDocument(W,H,content,getComputedStyle(heading).fontFamily),filename:base+'-区块.svg',baseName:base,width:W,height:H,svgCount:out.svgCount,tableCount:els.filter(function(e){return e.localName==='table';}).length,lineCount:out.textCount,warnings:out.warnings},out,pad-b.left,pad-b.top);
  }

  // ---------- 写入剪贴板 / 下载 ----------

  function flashButton(btn, icon, title, isError) {
    if (!btn.hasAttribute('data-icon')) btn.setAttribute('data-icon', btn.innerHTML);
    if (!btn.hasAttribute('data-title')) btn.setAttribute('data-title', btn.title || '');
    btn.innerHTML = icon;
    btn.title = title;
    if (isError) btn.style.color = '#b42318';
    var t = setTimeout(function () {
      btn.innerHTML = btn.getAttribute('data-icon') || '';
      btn.title = btn.getAttribute('data-title') || '';
      btn.style.color = '';
    }, isError ? 4000 : 1600);
    state.timers.push(t);
    if (state.timers.length > 40) state.timers.splice(0, state.timers.length - 20);
  }

  async function copyText(text) {
    // Tampermonkey 里优先用 GM_setClipboard（不依赖页面焦点），其次是 Clipboard API，最后是 execCommand
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        return 'gm_setclipboard';
      }
    } catch (e0) {}
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return 'clipboard-api';
      }
    } catch (e1) {}
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e3) {}
    ta.remove();
    if (!ok) throw new Error('浏览器拒绝了剪贴板写入');
    return 'execCommand';
  }

  // ---------- 复制为「图片」/「表格 + 文字」（这样粘贴到 PPT 不是一串 SVG 代码） ----------

  async function svgToPngBlob(svgText, width, height) {
    var url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
    try {
      var img = new Image();
      await new Promise(function (res, rej) {
        img.onload = function () { res(); };
        img.onerror = function () { rej(new Error('SVG 光栅化失败')); };
        img.src = url;
      });
      var scale = Math.max(1, Math.min(3, 1600 / Math.max(1, width)));
      var cw = Math.max(1, Math.round(width * scale));
      var ch = Math.max(1, Math.round(height * scale));
      var canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(img, 0, 0, cw, ch);
      var blob = await new Promise(function (res) { canvas.toBlob(res, 'image/png'); });
      if (!blob) throw new Error('PNG 生成失败');
      return blob;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function clipboardReady() {
    return typeof ClipboardItem !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.write === 'function';
  }

  // 将完整 SVG 作为矢量图像写入系统剪贴板。
  // 注意：不同 Chromium / Office 版本对 image/svg+xml 剪贴板格式的支持不同；
  // 如果浏览器拒绝该 MIME，明确报错，用户可改用「下载 SVG」后插入 PPT。
  async function copySvgVector(svgText) {
    if (!clipboardReady()) throw new Error('浏览器不支持剪贴板写入；请使用「下载 SVG」');
    var cleanSvg = String(svgText).replace(/^\uFEFF/, '');
    if (!/^[\s\S]*<svg[\s>]/i.test(cleanSvg) || !/<\/svg>\s*$/i.test(cleanSvg)) {
      throw new Error('生成的 SVG 源码不完整');
    }
    var blob = new Blob([cleanSvg], { type: 'image/svg+xml' });
    var item;
    try {
      item = new ClipboardItem({ 'image/svg+xml': blob });
    } catch (e) {
      throw new Error('当前浏览器不允许将 SVG 写入剪贴板：' + ((e && e.message) || e));
    }
    try {
      await navigator.clipboard.write([item]);
    } catch (e) {
      throw new Error('SVG 矢量剪贴板写入失败：' + ((e && e.message) || e) + '。请使用「下载 SVG」再插入 PPT。');
    }
    return 'image/svg+xml';
  }

  // PNG 仅作为兼容性备用；不会替代矢量复制。
  async function copyImage(svgText, width, height) {
    if (!clipboardReady()) throw new Error('浏览器不支持写入图片剪贴板');
    var blob = await svgToPngBlob(svgText, width, height);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return 'image/png';
  }

  async function copyHtml(html, text) {
    if (clipboardReady()) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text || ''], { type: 'text/plain' })
      })]);
      return 'text/html';
    }
    if (typeof GM_setClipboard === 'function') {
      GM_setClipboard(html, 'html');
      return 'gm_setclipboard-html';
    }
    throw new Error('浏览器不支持写入富文本剪贴板');
  }

  // ---------- 复制为 HTML（粘贴到 PPT / Word：链接保持可点击、文字与数值可编辑） ----------
  // PowerPoint 在粘贴 SVG 或「转换为形状」时会移除 SVG 内的 <a> 超链接，所以链接要经 HTML 剪贴板保留：
  // 把当前可见 DOM 序列化为带内联样式的自包含 HTML，输入框/下拉框冻结为当前显示值（不重算）。

  function htmlColor(css) {
    var c = normalizeCssColor(css);
    if (!c) return '';
    if (c.a <= 0.001) return 'transparent';
    var hex = '#' + [c.r, c.g, c.b].map(function (v) { return Math.round(v).toString(16).padStart(2, '0'); }).join('');
    return c.a < 0.999 ? 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + round2(c.a) + ')' : hex;
  }

  function pxNumber(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }

  function kebab(name) { return name.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); }); }

  function htmlInlineStyle(cs) {
    var out = [];
    function add(k, v) { if (v !== '' && v != null) out.push(k + ':' + v); }
    add('color', htmlColor(cs.color));
    var bg = htmlColor(cs.backgroundColor); if (bg && bg !== 'transparent') add('background-color', bg);
    add('font-family', cs.fontFamily);
    add('font-size', cs.fontSize);
    if (cs.fontWeight && cs.fontWeight !== '400' && cs.fontWeight !== 'normal') add('font-weight', cs.fontWeight);
    if (cs.fontStyle && cs.fontStyle !== 'normal') add('font-style', cs.fontStyle);
    if (cs.lineHeight && cs.lineHeight !== 'normal') add('line-height', cs.lineHeight);
    if (cs.letterSpacing && cs.letterSpacing !== 'normal' && cs.letterSpacing !== '0px') add('letter-spacing', cs.letterSpacing);
    if (cs.textAlign && /^(center|right|end|justify)$/.test(cs.textAlign)) add('text-align', cs.textAlign);
    if (cs.textDecorationLine && cs.textDecorationLine !== 'none') add('text-decoration', cs.textDecorationLine);
    if (cs.whiteSpace && /^pre/.test(cs.whiteSpace)) add('white-space', cs.whiteSpace);
    if (cs.textTransform && cs.textTransform !== 'none') add('text-transform', cs.textTransform);
    var sides = ['Top', 'Right', 'Bottom', 'Left'];
    var uniform = sides.every(function (sd) {
      return Math.abs(pxNumber(cs['border' + sd + 'Width']) - pxNumber(cs.borderTopWidth)) < 0.05 &&
        cs['border' + sd + 'Style'] === cs.borderTopStyle && cs['border' + sd + 'Color'] === cs.borderTopColor;
    });
    if (uniform) {
      var bw = pxNumber(cs.borderTopWidth);
      if (bw > 0 && cs.borderTopStyle !== 'none' && cs.borderTopStyle !== 'hidden') {
        add('border', round2(bw) + 'px ' + cs.borderTopStyle + ' ' + (htmlColor(cs.borderTopColor) || '#000000'));
      }
    } else {
      sides.forEach(function (sd) {
        var w = pxNumber(cs['border' + sd + 'Width']), st = cs['border' + sd + 'Style'];
        if (w > 0 && st !== 'none' && st !== 'hidden') add('border-' + sd.toLowerCase(), round2(w) + 'px ' + st + ' ' + (htmlColor(cs['border' + sd + 'Color']) || '#000000'));
      });
    }
    var radius = pxNumber(cs.borderTopLeftRadius);
    if (radius > 0) add('border-radius', round2(radius) + 'px');
    ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'].forEach(function (k) {
      var v = pxNumber(cs[k]); if (v > 0) add(kebab(k), round2(v) + 'px');
    });
    ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'].forEach(function (k) {
      var v = pxNumber(cs[k]); if (v !== 0) add(kebab(k), round2(v) + 'px');
    });
    return out.join(';');
  }

  function htmlControlValue(el) {
    var tag = el.localName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'select') { var o = el.options && el.options[el.selectedIndex]; return o ? o.text : ''; }
    if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit' || type === 'hidden' || type === 'file') return null;
    if (tag === 'textarea') return el.value != null ? String(el.value) : (el.textContent || '');
    if (el.value != null && String(el.value) !== '') return String(el.value);
    return el.getAttribute('value') || '';
  }

  function svgElementToDataUri(el, w, h) {
    var clone = el.cloneNode(true);
    clone.querySelectorAll('script,foreignObject').forEach(function (n) { n.remove(); });
    [clone].concat(Array.from(clone.querySelectorAll('*'))).forEach(function (n) {
      Array.from(n.attributes).forEach(function (a) { if (/^on/i.test(a.name)) n.removeAttribute(a.name); });
      if (n.getAttribute('class')) n.removeAttribute('class');
    });
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!clone.getAttribute('width')) clone.setAttribute('width', round2(w));
    if (!clone.getAttribute('height')) clone.setAttribute('height', round2(h));
    var text = new XMLSerializer().serializeToString(clone);
    var bytes = new TextEncoder().encode(text), bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'data:image/svg+xml;base64,' + btoa(bin);
  }

  function htmlIsInline(node) {
    if (!node) return false;
    if (node.nodeType === 3) return true;
    if (node.nodeType !== 1) return false;
    var d = getComputedStyle(node).display || '';
    return !/^(block|flex|grid|list-item|table|flow-root)/.test(d);
  }

  async function serializeHtmlChild(node, ctx) {
    if (node.nodeType === 3) {
      var t = node.nodeValue || '';
      if (!t) return '';
      if (ctx.inPre) { ctx.lines.push(t); return escXml(t); }
      if (!t.trim()) {
        return (node.previousSibling && node.nextSibling && htmlIsInline(node.previousSibling) && htmlIsInline(node.nextSibling)) ? ' ' : '';
      }
      t = t.replace(/\s+/g, ' ');
      ctx.lines.push(t);
      return escXml(t);
    }
    if (node.nodeType === 1) return await serializeHtmlNode(node, ctx);
    return '';
  }

  async function serializeHtmlNode(el, ctx) {
    if (!el || el.nodeType !== 1) return '';
    if (el.hasAttribute(TOOLBAR) || (el !== ctx.root && (el.hasAttribute(MARK) || el.hasAttribute(SECTION_MARK)))) return '';
    var tag = el.localName.toLowerCase();
    if (/^(script|style|noscript|template|meta|link|head|title)$/.test(tag)) return '';
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return '';
    if (el.matches('.katex-mathml,.MathJax_Preview,.MJX_Assistive_MathML,mjx-assistive-mml,annotation,annotation-xml,[hidden],.sr-only,.visually-hidden')) return '';
    if (tag === 'button' && !getLink(el) && el.getAttribute('role') !== 'link') return '';

    // 表单控件冻结为当前显示值：输入框保留边框/底色外观，但输出的是可编辑文本。
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      var val = htmlControlValue(el);
      if (val === null) return '';
      ctx.lines.push(val);
      var cstyle = htmlInlineStyle(cs) + ';display:inline-block;min-width:24px';
      return '<span style="' + escAttr(cstyle) + '">' + (escXml(val) || '&nbsp;') + '</span>';
    }
    if (tag === 'br') return '<br>';
    if (tag === 'hr' || el.getAttribute('data-d-component') === 'divider') {
      var dc = htmlColor(cs.backgroundColor);
      if (!dc || dc === 'transparent') dc = htmlColor(cs.borderTopColor) || '#cbd5e1';
      return '<div style="border-top:1px solid ' + dc + ';height:0;line-height:0;font-size:1px;margin:8px 0"></div>';
    }

    if (tag === 'img' || tag === 'canvas') {
      var r = el.getBoundingClientRect();
      var w = Math.round(r.width || el.naturalWidth || 0), h = Math.round(r.height || el.naturalHeight || 0);
      var data = tag === 'canvas' ? canvasImage(el) : await imageAsDataUri(imageSource(el), el);
      if (!data) return '';
      if (/^data:image\/svg\+xml/i.test(data) && !/;base64,/i.test(data)) {
        try {
          data = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(decodeURIComponent(data.slice(data.indexOf(',') + 1)))));
        } catch (e) {}
      }
      ctx.images++;
      return '<img src="' + escAttr(data) + '"' + (w ? ' width="' + w + '"' : '') + (h ? ' height="' + h + '"' : '') + ' style="vertical-align:middle">';
    }
    if (tag === 'svg') {
      var sr = el.getBoundingClientRect();
      var sw = Math.round(sr.width), sh = Math.round(sr.height);
      if (!(sw > 0 && sh > 0) || (sw <= 20 && sh <= 20)) return '';
      ctx.images++;
      return '<img src="' + escAttr(svgElementToDataUri(el, sw, sh)) + '" width="' + sw + '" height="' + sh + '" style="vertical-align:middle">';
    }

    if (tag === 'a' && !ctx.inAnchor) {
      var href = getLink(el);
      if (href) {
        var inner = '', prevAnchor = ctx.inAnchor;
        ctx.inAnchor = true;
        for (var i = 0; i < el.childNodes.length; i++) inner += await serializeHtmlChild(el.childNodes[i], ctx);
        ctx.inAnchor = prevAnchor;
        if (!inner) return '';
        ctx.links++;
        return '<a href="' + escAttr(href) + '" target="_blank" rel="noopener noreferrer" style="' + escAttr(htmlInlineStyle(cs)) + '">' + inner + '</a>';
      }
    }

    var wasPre = ctx.inPre;
    if (tag === 'pre') ctx.inPre = true;
    var html = '';
    for (var j = 0; j < el.childNodes.length; j++) html += await serializeHtmlChild(el.childNodes[j], ctx);
    ctx.inPre = wasPre;

    var display = cs.display || '';
    if (display === 'contents') return html;

    // 表格/列表保留原标签，PowerPoint 粘贴后是原生表格与项目符号。
    if (/^(table|thead|tbody|tfoot|tr|td|th)$/.test(tag)) {
      var tstyle = htmlInlineStyle(cs);
      if (tag === 'table') tstyle += ';border-collapse:collapse';
      if ((tag === 'td' || tag === 'th') && pxNumber(cs.borderTopWidth) === 0) tstyle += ';border:1px solid #c9c9c9;padding:5px 9px';
      if (tag === 'td' || tag === 'th') ctx.lines.push('\t');
      if (tag === 'tr') ctx.lines.push('\n');
      return '<' + tag + (tstyle ? ' style="' + escAttr(tstyle) + '"' : '') + '>' + html + '</' + tag + '>';
    }
    if (/^(ul|ol|li)$/.test(tag)) {
      var lstyle = htmlInlineStyle(cs);
      if (tag !== 'li' && pxNumber(cs.paddingLeft) === 0) lstyle += ';padding-left:22px';
      return '<' + tag + (lstyle ? ' style="' + escAttr(lstyle) + '"' : '') + '>' + html + '</' + tag + '>';
    }

    var block = /^(block|flex|grid|list-item|flow-root)$/.test(display) || /^(div|p|h[1-6]|section|article|header|footer|main|aside|nav|figure|figcaption|blockquote)$/.test(tag);
    var outTag = block ? 'div' : 'span';
    var style = htmlInlineStyle(cs);
    if (!html) {
      var hasBox = /background-color|border|padding/.test(style);
      if (!hasBox) return '';
      return '<div' + (style ? ' style="' + escAttr(style) + '"' : '') + '></div>';
    }
    var res = '<' + outTag + (style ? ' style="' + escAttr(style) + '"' : '') + '>' + html + '</' + outTag + '>';
    if (block) ctx.lines.push('\n');
    return res;
  }

  function sectionRootElements(heading) {
    var els = collectSectionElements(heading), allowed = new Set(els);
    return els.filter(function (e) { return !allowed.has(e.parentElement); });
  }

  async function buildCopyHtml(roots) {
    var ctx = { lines: [], inAnchor: false, inPre: false, images: 0, links: 0, root: roots[0] };
    var html = '';
    for (var i = 0; i < roots.length; i++) html += await serializeHtmlNode(roots[i], ctx);
    if (!html) throw new Error('没有可复制的内容');
    var text = ctx.lines.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    var r = roots[0] && roots[0].getBoundingClientRect ? roots[0].getBoundingClientRect() : null;
    var width = r && r.width > 0 ? Math.ceil(r.width) : 640;
    var doc = '<div style="font-family:\'Segoe UI\',\'Microsoft YaHei\',\'PingFang SC\',sans-serif;font-size:14px;line-height:1.5;color:#0f172a;background-color:#ffffff;width:' + width + 'px;padding:12px;box-sizing:border-box">' + html + '</div>';
    return { html: doc, text: text || (roots[0].textContent || '').trim(), links: ctx.links, images: ctx.images };
  }

    function saveFile(text, filename, mime) {
    var blob = text instanceof Blob ? text : new Blob([text], { type: mime||'image/svg+xml;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    var t = setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    state.timers.push(t);
  }

  // ---------- 卡片右上角的导出图标按钮 ----------

  // 复制/下载操作使用不同的语义图标：HTML、SVG 矢量、PNG 图片、SVG 源码、下载。
  var ICON_COPY_SVG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.2 5.2H4.8A1.8 1.8 0 0 0 3 7v8.2A1.8 1.8 0 0 0 4.8 17h8.4a1.8 1.8 0 0 0 1.8-1.8v-2.4"/><path d="M8.2 11.8 16.8 3.2M11.4 3.2h5.4v5.4"/><path d="m6.4 9.2 1.8 1.8-1.8 1.8"/></svg>';
  var ICON_COPY_PNG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.8" y="3.8" width="14.4" height="12.4" rx="2"/><circle cx="7.1" cy="7.6" r="1.35"/><path d="m4.2 14 3.5-3.5 2.4 2.2 2.1-2 3.6 3.3"/></svg>';
  var ICON_COPY_SOURCE = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.2 5.2-4 4.8 4 4.8M12.8 5.2l4 4.8-4 4.8M11.2 3.8 8.8 16.2"/></svg>';
  var ICON_DOWNLOAD = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.6"/><path d="M4.7 7.3 8 10.6l3.3-3.3"/><path d="M2.8 13.3h10.4"/></svg>';
  var ICON_HTML = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M2 7h16m-9 3-2 2 2 2m2-4 2 2-2 2"/></svg>';
  var ICON_DONE = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5 6.4 12 13 4.8"/></svg>';
  var ICON_FAIL = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.8 14 13H2Z"/><path d="M8 6.6v3"/><path d="M8 11.4h.01"/></svg>';

  function decorate(card) {
    if (state.destroyed) return false;
    if (card.parentElement && card.parentElement.closest(CARD_SEL)) return false;
    if (card.hasAttribute(MARK)) return false;
    if (card.closest('['+ TOOLBAR +']')) return false;
    if (!card.textContent.trim() && !card.querySelector('svg,img,canvas,table')) return false;

    // Overlay toolbar without changing layout or interrupting original grid/flex spacing.
    var bar=document.createElement('div');
    bar.setAttribute(TOOLBAR,VERSION);
    if(getComputedStyle(card).position==='static'){
      state.positions.set(card,card.style.position);
      card.style.position='relative';
    }
    bar.style.cssText='position:absolute;top:5px;right:5px;display:flex;flex-wrap:nowrap;justify-content:flex-end;align-items:center;gap:1px;z-index:20;pointer-events:none;line-height:1;font-family:inherit;width:max-content;max-width:calc(100% - 10px);padding:2px;background:rgba(255,255,255,.38);-webkit-backdrop-filter:blur(7px);backdrop-filter:blur(7px);border:1px solid rgba(148,163,184,.22);border-radius:9px;box-shadow:0 1px 4px rgba(15,23,42,.045);opacity:.58;transition:opacity .16s ease,background .16s ease;';
    bar.addEventListener('mouseenter',function(){bar.style.opacity='1';bar.style.background='rgba(255,255,255,.82)';});
    bar.addEventListener('mouseleave',function(){bar.style.opacity='.58';bar.style.background='rgba(255,255,255,.38)';});
    bar.appendChild(makeButton('copy-html', '复制整卡为 HTML（粘贴到 PPT/Word：链接可点击、文字可编辑）', ICON_HTML));
    bar.lastChild.title = '复制整卡为 HTML（粘贴到 PPT/Word：链接保持可点击、文字与数值可编辑；PowerPoint 会移除 SVG 内超链接）';
    bar.appendChild(makeButton('copy-svg', '复制整卡 SVG 矢量图', ICON_COPY_SVG));
    bar.lastChild.title = '复制整卡 SVG 矢量图（浏览器/设计工具；PowerPoint 不保留 SVG 超链接，需链接请用「复制为 HTML」）';
    bar.appendChild(makeButton('copy-png', '复制整卡 PNG 图片', ICON_COPY_PNG));
    bar.lastChild.title = '复制整卡 PNG 图片（备用，不可取消组合）';
    bar.appendChild(makeButton('copy-source', '复制整卡 SVG 源码', ICON_COPY_SOURCE));
    bar.lastChild.title = '复制整卡 SVG 源码（文本，可用于代码编辑）';
    bar.appendChild(makeButton('download', '下载整卡 SVG（.svg）', ICON_DOWNLOAD));
    card.insertBefore(bar, card.firstChild);
    state.owners.set(bar,card);
    card.setAttribute(MARK, '1');
    return true;
  }

  function makeButton(act, label, icon) {
    var b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-act', act);
    b.setAttribute('aria-label', label);
    b.setAttribute('data-icon', icon);
    b.setAttribute('data-title', label);
    b.title = label;
    b.innerHTML = icon;
    b.style.cssText = 'pointer-events:auto;appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:0 0 24px;width:24px;height:24px;padding:0;margin:0;border:1px solid transparent;background:transparent;color:#52647a;border-radius:6px;cursor:pointer;font-family:inherit;line-height:1;transition:background .15s,border-color .15s,color .15s;' ;
    b.addEventListener('mouseenter', function () { b.style.background = '#eff6ff'; b.style.borderColor = '#dbeafe'; b.style.color = '#1d4ed8';  });
    b.addEventListener('mouseleave', function () { b.style.background = 'transparent'; b.style.borderColor = 'transparent'; b.style.color = '#52647a';  });
    return b;
  }

  // 普通 Markdown 标题：把两个图标挂在标题右上角（绝对定位，不影响排版）
  // 只处理二级标题（h2），且该节必须含表格或图形（如「两种方案对比」「以 RANKL 50 ng/mL 组为例」）
  function decorateHeading(h) {
    if (state.destroyed) return false;
    if (headingLevel(h) !== 2) return false;
    if (h.closest(CARD_SEL)) return false;
    if (h.hasAttribute(SECTION_MARK) || h.querySelector('[' + TOOLBAR + ']')) return false;
    var prof = sectionProfile(h);
    if (prof.card) return false;                       // 里面有智能卡片（卡片自己已有按钮）
    if (!prof.table && !prof.img) return false;        // 纯文字小节不处理

    h.setAttribute(SECTION_MARK, '1');
    var bar = document.createElement('div');
    bar.setAttribute(TOOLBAR, VERSION);
    bar.style.cssText = 'position:relative;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:1px;z-index:2;pointer-events:none;line-height:1;font-family:inherit;width:max-content;max-width:100%;padding:1px 2px;margin:1px 0 3px auto;background:rgba(255,255,255,.34);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border:1px solid rgba(148,163,184,.18);border-radius:8px;box-shadow:0 1px 3px rgba(15,23,42,.035);opacity:.62;transition:opacity .16s ease;';
    bar.addEventListener('mouseenter',function(){bar.style.opacity='1';});
    bar.addEventListener('mouseleave',function(){bar.style.opacity='.62';});
    bar.appendChild(makeButton('copy-html', '复制该节为 HTML（粘贴到 PPT/Word：链接可点击、文字可编辑）', ICON_HTML));
    bar.lastChild.title = '复制该节为 HTML（表格保留为表格；链接可点击、文字可编辑）';
    bar.appendChild(makeButton('copy-svg', '复制该节 SVG 矢量图', ICON_COPY_SVG));
    bar.lastChild.title = '复制该节 SVG 矢量图（浏览器/设计工具；PowerPoint 不保留 SVG 超链接，需链接请用「复制为 HTML」）';
    bar.appendChild(makeButton('copy-png', '复制该节 PNG 图片', ICON_COPY_PNG));
    bar.lastChild.title = '复制该节 PNG 图片（备用，不可取消组合）';
    bar.appendChild(makeButton('copy-source', '复制该节 SVG 源码', ICON_COPY_SOURCE));
    bar.lastChild.title = '复制该节 SVG 源码（文本，可用于代码编辑）';
    bar.appendChild(makeButton('download', '下载该节 SVG（.svg）', ICON_DOWNLOAD));
    if (h.parentNode) h.parentNode.insertBefore(bar, h.nextSibling);
    state.sections.set(bar, h);
    return true;
  }

  // ChatGPT 文章/文献类「图片 + 右侧文字」组合行：
  // 识别直接包含图片框与文字/链接列的 row，将整行作为一个 SVG 画布导出。
  // 工具栏作为 row 的前置兄弟节点插入，不会成为 flex 子项，也不会挤压/遮挡图片和文字。
  function isCompositeMediaRow(row) {
    if (!row || row.nodeType !== 1 || row.getAttribute('data-d-component') !== 'row') return false;
    if (row.hasAttribute(MARK) || row.closest('[' + TOOLBAR + ']') || row.closest(CARD_SEL)) return false;
    var children = Array.prototype.filter.call(row.children, function (el) {
      return !el.hasAttribute(TOOLBAR);
    });
    if (children.length < 2) return false;
    var hasMediaColumn = children.some(function (el) {
      return !!(el.matches('[data-d-image-frame]') ||
        el.querySelector('[data-d-image-frame], img, svg, canvas'));
    });
    var textColumns = children.filter(function (el) {
      return !!((el.textContent || '').trim() && el.querySelector('a[href], [data-d-component="link"][href]'));
    });
    var hasImage = !!row.querySelector('img[src], svg, canvas');
    return hasMediaColumn && textColumns.length > 0 && hasImage;
  }

  function decorateCompositeMediaRow(row) {
    if (state.destroyed || !isCompositeMediaRow(row)) return false;
    var bar = document.createElement('div');
    bar.setAttribute(TOOLBAR, VERSION);
    bar.style.cssText = 'position:relative;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:1px;z-index:6;pointer-events:none;line-height:1;font-family:inherit;width:100%;box-sizing:border-box;padding:1px 0;margin:0 0 2px 0;opacity:.62;transition:opacity .16s ease;'
    bar.addEventListener('mouseenter',function(){bar.style.opacity='1';});
    bar.addEventListener('mouseleave',function(){bar.style.opacity='.62';});;
    bar.appendChild(makeButton('copy-html', '复制整组为 HTML（粘贴到 PPT/Word：链接可点击、文字可编辑）', ICON_HTML));
    bar.lastChild.title = '复制整组为 HTML（粘贴到 PPT/Word：链接保持可点击、文字可编辑）';
    bar.appendChild(makeButton('copy-svg', '复制整组 SVG 矢量图', ICON_COPY_SVG));
    bar.lastChild.title = '将左侧图片与右侧全部文字、链接合成为一个完整 SVG 并复制';
    bar.appendChild(makeButton('copy-source', '复制整组 SVG 源码', ICON_COPY_SOURCE));
    bar.lastChild.title = '复制整组 SVG XML 源码';
    bar.appendChild(makeButton('download', '下载整组 SVG', ICON_DOWNLOAD));
    if (row.parentNode) row.parentNode.insertBefore(bar, row);
    row.setAttribute(MARK, 'composite-row');
    state.owners.set(bar, row);
    return true;
  }

  function scan() {
    if (state.destroyed) return 0;
    var added = 0;
    var cards = document.querySelectorAll(CARD_SEL);
    for (var i = 0; i < cards.length; i++) {
      if (decorate(cards[i])) added++;
    }
    var compositeRows = document.querySelectorAll('[data-d-component="row"]');
    for (var cr = 0; cr < compositeRows.length; cr++) {
      if (decorateCompositeMediaRow(compositeRows[cr])) added++;
    }
    var heads = document.querySelectorAll(HEADING_SEL);
    for (var j = 0; j < heads.length; j++) {
      if (decorateHeading(heads[j])) added++;
    }
    return added;
  }

  function scheduleScan() {
    if (state.destroyed || state.scheduled) return;
    state.scheduled = setTimeout(function () {
      state.scheduled = 0;
      scan();
    }, 300);
    state.timers.push(state.scheduled);
  }

  function showExportStatus(pack,action) {
    var t=document.createElement('div');t.setAttribute(TOOLBAR,VERSION);
    t.style.cssText='position:fixed;right:20px;bottom:20px;z-index:2147483647;max-width:420px;padding:12px 16px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#182433;font:14px/1.5 sans-serif;white-space:pre-wrap;box-shadow:0 3px 16px #0002;cursor:pointer;';
    t.textContent=action+'\n'+reportText(pack)+(pack.warnings.length?'\n部分内容未完整导出，详情见浏览器控制台。':'')+'\n点击关闭';
    t.addEventListener('click',function(){t.remove();});document.body.appendChild(t);
    setTimeout(function(){t.remove();},6500);
  }
  async function onClick(ev) {
    var target = ev.target;
    if (!target || !target.closest) return;
    var btn = target.closest('button[data-act]');
    if (!btn) return;
    var bar = btn.closest('[' + TOOLBAR + ']');
    if (!bar) return;
    var card = state.owners.get(bar) || null;
    var heading = card ? null : state.sections.get(bar);
    if (!card && !heading) return;
    ev.preventDefault();
    ev.stopPropagation();
    var act = btn.getAttribute('data-act');
    var kind = card ? 'card' : 'section';
    state.clicks++;
    try {
      if (act === 'copy-html') {
        var htmlRoots = card ? [card] : sectionRootElements(heading);
        var htmlPack = await buildCopyHtml(htmlRoots);
        var htmlMethod = await copyHtml(htmlPack.html, htmlPack.text);
        state.last = { act: act, kind: kind, mode: 'html', ok: true, method: htmlMethod, chars: htmlPack.html.length, links: htmlPack.links, images: htmlPack.images, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制为 HTML（粘贴到 PPT/Word：链接可点击、文字可编辑）');
        return;
      }
      var built = await (card ? buildCardSvg(card) : buildSectionSvg(heading));
      if (!built.svg) throw new Error('没有可导出的内容');
      if (built.warnings && built.warnings.length) console.warn('[整卡导出]', built.warnings);
      var warningSuffix = built.warnings && built.warnings.length ? '（有 '+built.warnings.length+' 项需检查，详情见控制台）' : '';
      if (act === 'copy-svg') {
        var vectorMethod = await copySvgVector(built.svg);
        state.last = { act: act, kind: kind, mode: 'vector-svg', ok: true, method: vectorMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        var linkNote = built.links && built.links.length ? '；含 ' + built.links.length + ' 个链接，PPT 需可点击请用「复制为 HTML」' : '';
        flashButton(btn, ICON_DONE, '已复制 SVG 矢量图' + linkNote + warningSuffix);
        showExportStatus(built, 'SVG 已写入剪贴板' + (built.links && built.links.length ? '\nPowerPoint 会移除 SVG 内的超链接；需要可点击链接请改用「复制为 HTML」后粘贴。' : ''));
      } else if (act === 'copy-source') {
        var sourceMethod = await copyText(built.svg);
        state.last = { act: act, kind: kind, mode: 'svg-source', ok: true, method: sourceMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制 SVG 源码（' + built.svg.length + ' 字符）');
      } else if (act === 'copy-png') {
        var pngMethod = await copyImage(built.svg, built.width, built.height);
        state.last = { act: act, kind: kind, mode: 'png', ok: true, method: pngMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制 PNG（仅图片，不可取消组合）');
      } else {
        saveFile(built.svg, built.filename);
        state.last = { act: 'download', kind: kind, ok: true, filename: built.filename, chars: built.svg.length, at: Date.now() };
        flashButton(btn, ICON_DONE, '已下载 ' + built.filename + warningSuffix);showExportStatus(built,'SVG 已下载');
      }
    } catch (err) {
      state.last = { act: act, ok: false, error: String((err && err.message) || err), at: Date.now() };
      flashButton(btn, ICON_FAIL, '导出失败：' + ((err && err.message) || err), true);
    }
  }

  function destroy() {
    state.destroyed = true;
    try { if (state.observer) state.observer.disconnect(); } catch (e) {}
    document.removeEventListener('click', onClick, true);
    for (var i = 0; i < state.timers.length; i++) clearTimeout(state.timers[i]);
    state.timers.length = 0;
    var bars = document.querySelectorAll('[' + TOOLBAR + ']');
    for (var j = 0; j < bars.length; j++) bars[j].remove();
    var marked = document.querySelectorAll('[' + MARK + ']');
    for (var k = 0; k < marked.length; k++) marked[k].removeAttribute(MARK);
    var sh = document.querySelectorAll('[' + SECTION_MARK + ']');
    for (var s = 0; s < sh.length; s++) {
      sh[s].removeAttribute(SECTION_MARK);
    }
    state.sections.clear();
    state.owners.clear();
    state.positions.forEach(function(p,e){e.style.position=p;});
    state.positions.clear();
  }

  var controller = {
    version: VERSION,
    cardSelector: CARD_SEL,
    toolbarSelector: '[' + TOOLBAR + ']',
    scan: scan,
    destroy: destroy,
    build: function (card) { return buildCardSvg(card); },
    buildSection: function (heading) { return buildSectionSvg(heading); },
    get stats() {
      return {
        cards: document.querySelectorAll(CARD_SEL).length,
        compositeRows: document.querySelectorAll('[' + MARK + '="composite-row"]').length,
        toolbars: document.querySelectorAll('[' + TOOLBAR + ']').length,
        sectionToolbars: state.sections.size,
        clicks: state.clicks,
        last: state.last,
        destroyed: state.destroyed
      };
    }
  };

  document.addEventListener('click', onClick, true);
  state.observer = new MutationObserver(scheduleScan);
  state.observer.observe(document.documentElement, { childList: true, subtree: true });
  scan();

  globalThis[NS] = controller;

  var svgCards = [];
  var allCards = document.querySelectorAll(CARD_SEL);
  for (var c = 0; c < allCards.length; c++) {
    if (allCards[c].hasAttribute(MARK)) svgCards.push(allCards[c]);
  }
  var decorated = 0;
  var titles = [];
  for (var d = 0; d < svgCards.length; d++) {
    if (svgCards[d].querySelector('[' + TOOLBAR + ']')) decorated++;
    var t = svgCards[d].textContent || '';
    titles.push(t.replace(/\s+/g, ' ').trim().slice(0, 28));
  }

  return {
    ok: decorated === svgCards.length && state.sections.size > 0 ? true : decorated === svgCards.length,
    summary: '已为 ' + decorated + '/' + svgCards.length + ' 张可导出的智能卡片/Box、' + state.sections.size + ' 个含表格/图形的标题区块添加导出工具栏',
    svg_card_count: svgCards.length,
    decorated_count: decorated,
    section_count: state.sections.size,
    toolbars: document.querySelectorAll('[' + TOOLBAR + ']').length,
    buttons: document.querySelectorAll('[' + TOOLBAR + '] button[data-act]').length,
    card_previews: titles,
    version: VERSION
  };
}

// ---- Tampermonkey 自动启动（脚本核心是上面的 run()，直接执行时会自动挂载）----
(function boot() {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { run({ auto: true }); }, { once: true });
  } else {
    run({ auto: true });
  }
})();
