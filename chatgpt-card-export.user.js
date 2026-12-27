// ==UserScript==
// @name         ChatGPT 智能卡片导出工具｜SVG · HTML · PPTX
// @namespace    https://tabbit.local/userscripts/chatgpt-card-svg-export
// @version      3.1.4
// @description  智能卡片导出工具：极简半透明工具栏、油猴菜单设置、SVG/HTML/PPTX 导出
// @author       Tabbit
// @icon          https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/icons/file-earmark-code-fill.svg?v=3.1.4
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      *
// @noframes
// ==/UserScript==

async function run(args) {
  // 在 ChatGPT 的「智能卡片」(div[data-d-component="card"]) 右上角追加两个图标按钮：
  // 把整张卡片（标题 + 内嵌 SVG + 分隔线 + 注释）合成为一张完整的 SVG，
  // 可以「复制 SVG」到剪贴板，或者「下载 SVG」文件。
  // v2.0 起：普通 Markdown 区块（标题 + 段落 + 表格，例如「两种方案对比」）同样支持，
  // 在含表格的标题右上角也给出「内容复制 / SVG 矢量复制 / PNG 复制 / 源码复制 / 下载」图标。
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
  var VERSION = '3.1.4';
  var PREF_KEY = '__tabbitCardExportPrefs_v314';
  var exportPrefs = loadExportPrefs();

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

  function loadExportPrefs() {
    var defaults = { html: false, pptx: false };
    try {
      var saved = typeof GM_getValue === 'function' ? GM_getValue(PREF_KEY, null) : null;
      if (!saved) saved = JSON.parse(localStorage.getItem('__tabbitCardExportPrefs_v313') || localStorage.getItem(PREF_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        defaults.html = saved.html === true;
        defaults.pptx = saved.pptx === true;
      }
    } catch (e) {}
    return defaults;
  }
  function saveExportPrefs() {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(PREF_KEY, { html: exportPrefs.html, pptx: exportPrefs.pptx });
      else localStorage.setItem(PREF_KEY, JSON.stringify(exportPrefs));
    } catch (e) {
      try { localStorage.setItem(PREF_KEY, JSON.stringify(exportPrefs)); } catch (ignore) {}
    }
  }
  function applyExportPrefs(root) {
    var scope = root || document;
    scope.querySelectorAll('button[data-act="download-html"]').forEach(function(b){ b.style.display = exportPrefs.html ? 'inline-flex' : 'none'; });
    scope.querySelectorAll('button[data-act="download-pptx"]').forEach(function(b){ b.style.display = exportPrefs.pptx ? 'inline-flex' : 'none'; });
  }
  function registerPreferenceMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    try {
      GM_registerMenuCommand('切换 HTML 下载入口', function () {
        exportPrefs.html = !exportPrefs.html; saveExportPrefs(); applyExportPrefs(document);
      });
      GM_registerMenuCommand('切换 PPT 下载入口', function () {
        exportPrefs.pptx = !exportPrefs.pptx; saveExportPrefs(); applyExportPrefs(document);
      });
    } catch (e) {}
  }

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
  // Minimal self-contained Open XML PPTX writer. SVG is embedded with a PNG fallback;
  // actual external links are native DrawingML shapes, not SVG-only hyperlinks.
  function pptZip(items) {
    var enc=new TextEncoder(),chunks=[],central=[],offset=0,cs=0;
    function crc(a){var c=0xffffffff;for(var v of a){c^=v;for(var j=0;j<8;j++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;}
    function header(n){var a=new Uint8Array(n);return [a,new DataView(a.buffer)];}
    for(var name of Object.keys(items)){
      var n=enc.encode(name),data=typeof items[name]==='string'?enc.encode(items[name]):items[name],c=crc(data);
      var [h,d]=header(30);d.setUint32(0,0x04034b50,true);d.setUint16(4,20,true);d.setUint16(6,0x800,true);d.setUint32(14,c,true);d.setUint32(18,data.length,true);d.setUint32(22,data.length,true);d.setUint16(26,n.length,true);
      var [ch,cd]=header(46);cd.setUint32(0,0x02014b50,true);cd.setUint16(4,20,true);cd.setUint16(6,20,true);cd.setUint16(8,0x800,true);cd.setUint32(16,c,true);cd.setUint32(20,data.length,true);cd.setUint32(24,data.length,true);cd.setUint16(28,n.length,true);cd.setUint32(42,offset,true);
      chunks.push(h,n,data);central.push(ch,n);offset+=h.length+n.length+data.length;cs+=ch.length+n.length;
    }
    var [e,ed]=header(22);ed.setUint32(0,0x06054b50,true);ed.setUint16(8,Object.keys(items).length,true);ed.setUint16(10,Object.keys(items).length,true);ed.setUint32(12,cs,true);ed.setUint32(16,offset,true);
    return new Blob(chunks.concat(central,[e]),{type:'application/vnd.openxmlformats-officedocument.presentationml.presentation'});
  }
  async function makePptx(pack) {
    var template={"_rels/.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL29mZmljZURvY3VtZW50IiBUYXJnZXQ9InBwdC9wcmVzZW50YXRpb24ueG1sIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkMiIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzL21ldGFkYXRhL3RodW1ibmFpbCIgVGFyZ2V0PSJkb2NQcm9wcy90aHVtYm5haWwuanBlZyIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDMiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wYWNrYWdlLzIwMDYvcmVsYXRpb25zaGlwcy9tZXRhZGF0YS9jb3JlLXByb3BlcnRpZXMiIFRhcmdldD0iZG9jUHJvcHMvY29yZS54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQ0IiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL2V4dGVuZGVkLXByb3BlcnRpZXMiIFRhcmdldD0iZG9jUHJvcHMvYXBwLnhtbCIvPjwvUmVsYXRpb25zaGlwcz4=","docProps/core.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8Y3A6Y29yZVByb3BlcnRpZXMgeG1sbnM6Y3A9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wYWNrYWdlLzIwMDYvbWV0YWRhdGEvY29yZS1wcm9wZXJ0aWVzIiB4bWxuczpkYz0iaHR0cDovL3B1cmwub3JnL2RjL2VsZW1lbnRzLzEuMS8iIHhtbG5zOmRjdGVybXM9Imh0dHA6Ly9wdXJsLm9yZy9kYy90ZXJtcy8iIHhtbG5zOmRjbWl0eXBlPSJodHRwOi8vcHVybC5vcmcvZGMvZGNtaXR5cGUvIiB4bWxuczp4c2k9Imh0dHA6Ly93d3cudzMub3JnLzIwMDEvWE1MU2NoZW1hLWluc3RhbmNlIj48ZGM6dGl0bGUvPjxkYzpzdWJqZWN0Lz48ZGM6Y3JlYXRvci8+PGNwOmtleXdvcmRzLz48ZGM6ZGVzY3JpcHRpb24+Z2VuZXJhdGVkIHVzaW5nIHB5dGhvbi1wcHR4PC9kYzpkZXNjcmlwdGlvbj48Y3A6bGFzdE1vZGlmaWVkQnk+U3RldmUgQ2Fubnk8L2NwOmxhc3RNb2RpZmllZEJ5PjxjcDpyZXZpc2lvbj4xPC9jcDpyZXZpc2lvbj48ZGN0ZXJtczpjcmVhdGVkIHhzaTp0eXBlPSJkY3Rlcm1zOlczQ0RURiI+MjAxMy0wMS0yN1QwOToxNDoxNlo8L2RjdGVybXM6Y3JlYXRlZD48ZGN0ZXJtczptb2RpZmllZCB4c2k6dHlwZT0iZGN0ZXJtczpXM0NEVEYiPjIwMTMtMDEtMjdUMDk6MTU6NThaPC9kY3Rlcm1zOm1vZGlmaWVkPjxjcDpjYXRlZ29yeS8+PC9jcDpjb3JlUHJvcGVydGllcz4=","docProps/app.xml":"PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pg0KPFByb3BlcnRpZXMgeG1sbnM9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L2V4dGVuZGVkLXByb3BlcnRpZXMiIHhtbG5zOnZ0PSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9kb2NQcm9wc1ZUeXBlcyI+PFRvdGFsVGltZT4xPC9Ub3RhbFRpbWU+PFdvcmRzPjA8L1dvcmRzPjxBcHBsaWNhdGlvbj5NaWNyb3NvZnQgTWFjaW50b3NoIFBvd2VyUG9pbnQ8L0FwcGxpY2F0aW9uPjxQcmVzZW50YXRpb25Gb3JtYXQ+T24tc2NyZWVuIFNob3cgKDQ6Myk8L1ByZXNlbnRhdGlvbkZvcm1hdD48UGFyYWdyYXBocz4wPC9QYXJhZ3JhcGhzPjxTbGlkZXM+MDwvU2xpZGVzPjxOb3Rlcz4wPC9Ob3Rlcz48SGlkZGVuU2xpZGVzPjA8L0hpZGRlblNsaWRlcz48TU1DbGlwcz4wPC9NTUNsaXBzPjxTY2FsZUNyb3A+ZmFsc2U8L1NjYWxlQ3JvcD48SGVhZGluZ1BhaXJzPjx2dDp2ZWN0b3Igc2l6ZT0iNCIgYmFzZVR5cGU9InZhcmlhbnQiPjx2dDp2YXJpYW50Pjx2dDpscHN0cj5UaGVtZTwvdnQ6bHBzdHI+PC92dDp2YXJpYW50Pjx2dDp2YXJpYW50Pjx2dDppND4xPC92dDppND48L3Z0OnZhcmlhbnQ+PHZ0OnZhcmlhbnQ+PHZ0Omxwc3RyPlNsaWRlIFRpdGxlczwvdnQ6bHBzdHI+PC92dDp2YXJpYW50Pjx2dDp2YXJpYW50Pjx2dDppND4wPC92dDppND48L3Z0OnZhcmlhbnQ+PC92dDp2ZWN0b3I+PC9IZWFkaW5nUGFpcnM+PFRpdGxlc09mUGFydHM+PHZ0OnZlY3RvciBzaXplPSIxIiBiYXNlVHlwZT0ibHBzdHIiPjx2dDpscHN0cj5PZmZpY2UgVGhlbWU8L3Z0Omxwc3RyPjwvdnQ6dmVjdG9yPjwvVGl0bGVzT2ZQYXJ0cz48TWFuYWdlcj48L01hbmFnZXI+PENvbXBhbnk+PC9Db21wYW55PjxMaW5rc1VwVG9EYXRlPmZhbHNlPC9MaW5rc1VwVG9EYXRlPjxTaGFyZWREb2M+ZmFsc2U8L1NoYXJlZERvYz48SHlwZXJsaW5rQmFzZT48L0h5cGVybGlua0Jhc2U+PEh5cGVybGlua3NDaGFuZ2VkPmZhbHNlPC9IeXBlcmxpbmtzQ2hhbmdlZD48QXBwVmVyc2lvbj4xNC4wMDAwPC9BcHBWZXJzaW9uPjwvUHJvcGVydGllcz4=","ppt/_rels/presentation.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9InNsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkMiIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9wcmludGVyU2V0dGluZ3MiIFRhcmdldD0icHJpbnRlclNldHRpbmdzL3ByaW50ZXJTZXR0aW5nczEuYmluIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkMyIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9wcmVzUHJvcHMiIFRhcmdldD0icHJlc1Byb3BzLnhtbCIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDQiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvdmlld1Byb3BzIiBUYXJnZXQ9InZpZXdQcm9wcy54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQ1IiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3RoZW1lIiBUYXJnZXQ9InRoZW1lL3RoZW1lMS54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQ2IiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3RhYmxlU3R5bGVzIiBUYXJnZXQ9InRhYmxlU3R5bGVzLnhtbCIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDciIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvc2xpZGUiIFRhcmdldD0ic2xpZGVzL3NsaWRlMS54bWwiLz48L1JlbGF0aW9uc2hpcHM+","ppt/presProps.xml":"PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pg0KPHA6cHJlc2VudGF0aW9uUHIgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iPjxwOmV4dExzdD48cDpleHQgdXJpPSJ7RTc2Q0U5NEEtNjAzQy00MTQyLUI5RUItNkQxMzcwMDEwQTI3fSI+PHAxNDpkaXNjYXJkSW1hZ2VFZGl0RGF0YSB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjAiLz48L3A6ZXh0PjxwOmV4dCB1cmk9IntEMzFBMDYyQS03OThBLTQzMjktQUJERC1CQkE4NTY2MjA1MTB9Ij48cDE0OmRlZmF1bHRJbWFnZURwaSB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjAiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOnByZXNlbnRhdGlvblByPg==","ppt/viewProps.xml":"PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pg0KPHA6dmlld1ByIHhtbG5zOmE9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9kcmF3aW5nbWwvMjAwNi9tYWluIiB4bWxuczpyPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzIiB4bWxuczpwPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcHJlc2VudGF0aW9ubWwvMjAwNi9tYWluIiBsYXN0Vmlldz0ic2xkVGh1bWJuYWlsVmlldyI+PHA6bm9ybWFsVmlld1ByPjxwOnJlc3RvcmVkTGVmdCBzej0iMTU2MjAiLz48cDpyZXN0b3JlZFRvcCBzej0iOTQ2NjAiLz48L3A6bm9ybWFsVmlld1ByPjxwOnNsaWRlVmlld1ByPjxwOmNTbGRWaWV3UHIgc25hcFRvR3JpZD0iMCIgc25hcFRvT2JqZWN0cz0iMSI+PHA6Y1ZpZXdQciB2YXJTY2FsZT0iMSI+PHA6c2NhbGU+PGE6c3ggbj0iMTI0IiBkPSIxMDAiLz48YTpzeSBuPSIxMjQiIGQ9IjEwMCIvPjwvcDpzY2FsZT48cDpvcmlnaW4geD0iLTE1MTIiIHk9Ii0xMTIiLz48L3A6Y1ZpZXdQcj48cDpndWlkZUxzdD48cDpndWlkZSBvcmllbnQ9ImhvcnoiIHBvcz0iMjE2MCIvPjxwOmd1aWRlIHBvcz0iMjg4MCIvPjwvcDpndWlkZUxzdD48L3A6Y1NsZFZpZXdQcj48L3A6c2xpZGVWaWV3UHI+PHA6bm90ZXNUZXh0Vmlld1ByPjxwOmNWaWV3UHI+PHA6c2NhbGU+PGE6c3ggbj0iMTAwIiBkPSIxMDAiLz48YTpzeSBuPSIxMDAiIGQ9IjEwMCIvPjwvcDpzY2FsZT48cDpvcmlnaW4geD0iMCIgeT0iMCIvPjwvcDpjVmlld1ByPjwvcDpub3Rlc1RleHRWaWV3UHI+PHA6Z3JpZFNwYWNpbmcgY3g9Ijc2MjAwIiBjeT0iNzYyMDAiLz48L3A6dmlld1ByPg==","ppt/theme/theme1.xml":"PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pg0KPGE6dGhlbWUgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIG5hbWU9Ik9mZmljZSBUaGVtZSI+PGE6dGhlbWVFbGVtZW50cz48YTpjbHJTY2hlbWUgbmFtZT0iT2ZmaWNlIj48YTpkazE+PGE6c3lzQ2xyIHZhbD0id2luZG93VGV4dCIgbGFzdENscj0iMDAwMDAwIi8+PC9hOmRrMT48YTpsdDE+PGE6c3lzQ2xyIHZhbD0id2luZG93IiBsYXN0Q2xyPSJGRkZGRkYiLz48L2E6bHQxPjxhOmRrMj48YTpzcmdiQ2xyIHZhbD0iMUY0OTdEIi8+PC9hOmRrMj48YTpsdDI+PGE6c3JnYkNsciB2YWw9IkVFRUNFMSIvPjwvYTpsdDI+PGE6YWNjZW50MT48YTpzcmdiQ2xyIHZhbD0iNEY4MUJEIi8+PC9hOmFjY2VudDE+PGE6YWNjZW50Mj48YTpzcmdiQ2xyIHZhbD0iQzA1MDREIi8+PC9hOmFjY2VudDI+PGE6YWNjZW50Mz48YTpzcmdiQ2xyIHZhbD0iOUJCQjU5Ii8+PC9hOmFjY2VudDM+PGE6YWNjZW50ND48YTpzcmdiQ2xyIHZhbD0iODA2NEEyIi8+PC9hOmFjY2VudDQ+PGE6YWNjZW50NT48YTpzcmdiQ2xyIHZhbD0iNEJBQ0M2Ii8+PC9hOmFjY2VudDU+PGE6YWNjZW50Nj48YTpzcmdiQ2xyIHZhbD0iRjc5NjQ2Ii8+PC9hOmFjY2VudDY+PGE6aGxpbms+PGE6c3JnYkNsciB2YWw9IjAwMDBGRiIvPjwvYTpobGluaz48YTpmb2xIbGluaz48YTpzcmdiQ2xyIHZhbD0iODAwMDgwIi8+PC9hOmZvbEhsaW5rPjwvYTpjbHJTY2hlbWU+PGE6Zm9udFNjaGVtZSBuYW1lPSJPZmZpY2UiPjxhOm1ham9yRm9udD48YTpsYXRpbiB0eXBlZmFjZT0iQ2FsaWJyaSIvPjxhOmVhIHR5cGVmYWNlPSIiLz48YTpjcyB0eXBlZmFjZT0iIi8+PGE6Zm9udCBzY3JpcHQ9IkpwYW4iIHR5cGVmYWNlPSLvvK3vvLMg77yw44K044K344OD44KvIi8+PGE6Zm9udCBzY3JpcHQ9IkhhbmciIHR5cGVmYWNlPSLrp5HsnYAg6rOg65SVIi8+PGE6Zm9udCBzY3JpcHQ9IkhhbnMiIHR5cGVmYWNlPSLlrovkvZMiLz48YTpmb250IHNjcmlwdD0iSGFudCIgdHlwZWZhY2U9IuaWsOe0sOaYjumrlCIvPjxhOmZvbnQgc2NyaXB0PSJBcmFiIiB0eXBlZmFjZT0iVGltZXMgTmV3IFJvbWFuIi8+PGE6Zm9udCBzY3JpcHQ9IkhlYnIiIHR5cGVmYWNlPSJUaW1lcyBOZXcgUm9tYW4iLz48YTpmb250IHNjcmlwdD0iVGhhaSIgdHlwZWZhY2U9IkFuZ3NhbmEgTmV3Ii8+PGE6Zm9udCBzY3JpcHQ9IkV0aGkiIHR5cGVmYWNlPSJOeWFsYSIvPjxhOmZvbnQgc2NyaXB0PSJCZW5nIiB0eXBlZmFjZT0iVnJpbmRhIi8+PGE6Zm9udCBzY3JpcHQ9Ikd1anIiIHR5cGVmYWNlPSJTaHJ1dGkiLz48YTpmb250IHNjcmlwdD0iS2htciIgdHlwZWZhY2U9Ik1vb2xCb3JhbiIvPjxhOmZvbnQgc2NyaXB0PSJLbmRhIiB0eXBlZmFjZT0iVHVuZ2EiLz48YTpmb250IHNjcmlwdD0iR3VydSIgdHlwZWZhY2U9IlJhYXZpIi8+PGE6Zm9udCBzY3JpcHQ9IkNhbnMiIHR5cGVmYWNlPSJFdXBoZW1pYSIvPjxhOmZvbnQgc2NyaXB0PSJDaGVyIiB0eXBlZmFjZT0iUGxhbnRhZ2VuZXQgQ2hlcm9rZWUiLz48YTpmb250IHNjcmlwdD0iWWlpaSIgdHlwZWZhY2U9Ik1pY3Jvc29mdCBZaSBCYWl0aSIvPjxhOmZvbnQgc2NyaXB0PSJUaWJ0IiB0eXBlZmFjZT0iTWljcm9zb2Z0IEhpbWFsYXlhIi8+PGE6Zm9udCBzY3JpcHQ9IlRoYWEiIHR5cGVmYWNlPSJNViBCb2xpIi8+PGE6Zm9udCBzY3JpcHQ9IkRldmEiIHR5cGVmYWNlPSJNYW5nYWwiLz48YTpmb250IHNjcmlwdD0iVGVsdSIgdHlwZWZhY2U9IkdhdXRhbWkiLz48YTpmb250IHNjcmlwdD0iVGFtbCIgdHlwZWZhY2U9IkxhdGhhIi8+PGE6Zm9udCBzY3JpcHQ9IlN5cmMiIHR5cGVmYWNlPSJFc3RyYW5nZWxvIEVkZXNzYSIvPjxhOmZvbnQgc2NyaXB0PSJPcnlhIiB0eXBlZmFjZT0iS2FsaW5nYSIvPjxhOmZvbnQgc2NyaXB0PSJNbHltIiB0eXBlZmFjZT0iS2FydGlrYSIvPjxhOmZvbnQgc2NyaXB0PSJMYW9vIiB0eXBlZmFjZT0iRG9rQ2hhbXBhIi8+PGE6Zm9udCBzY3JpcHQ9IlNpbmgiIHR5cGVmYWNlPSJJc2tvb2xhIFBvdGEiLz48YTpmb250IHNjcmlwdD0iTW9uZyIgdHlwZWZhY2U9Ik1vbmdvbGlhbiBCYWl0aSIvPjxhOmZvbnQgc2NyaXB0PSJWaWV0IiB0eXBlZmFjZT0iVGltZXMgTmV3IFJvbWFuIi8+PGE6Zm9udCBzY3JpcHQ9IlVpZ2giIHR5cGVmYWNlPSJNaWNyb3NvZnQgVWlnaHVyIi8+PGE6Zm9udCBzY3JpcHQ9Ikdlb3IiIHR5cGVmYWNlPSJTeWxmYWVuIi8+PC9hOm1ham9yRm9udD48YTptaW5vckZvbnQ+PGE6bGF0aW4gdHlwZWZhY2U9IkNhbGlicmkiLz48YTplYSB0eXBlZmFjZT0iIi8+PGE6Y3MgdHlwZWZhY2U9IiIvPjxhOmZvbnQgc2NyaXB0PSJKcGFuIiB0eXBlZmFjZT0i77yt77yzIO+8sOOCtOOCt+ODg+OCryIvPjxhOmZvbnQgc2NyaXB0PSJIYW5nIiB0eXBlZmFjZT0i66eR7J2AIOqzoOuUlSIvPjxhOmZvbnQgc2NyaXB0PSJIYW5zIiB0eXBlZmFjZT0i5a6L5L2TIi8+PGE6Zm9udCBzY3JpcHQ9IkhhbnQiIHR5cGVmYWNlPSLmlrDntLDmmI7pq5QiLz48YTpmb250IHNjcmlwdD0iQXJhYiIgdHlwZWZhY2U9IkFyaWFsIi8+PGE6Zm9udCBzY3JpcHQ9IkhlYnIiIHR5cGVmYWNlPSJBcmlhbCIvPjxhOmZvbnQgc2NyaXB0PSJUaGFpIiB0eXBlZmFjZT0iQ29yZGlhIE5ldyIvPjxhOmZvbnQgc2NyaXB0PSJFdGhpIiB0eXBlZmFjZT0iTnlhbGEiLz48YTpmb250IHNjcmlwdD0iQmVuZyIgdHlwZWZhY2U9IlZyaW5kYSIvPjxhOmZvbnQgc2NyaXB0PSJHdWpyIiB0eXBlZmFjZT0iU2hydXRpIi8+PGE6Zm9udCBzY3JpcHQ9IktobXIiIHR5cGVmYWNlPSJEYXVuUGVuaCIvPjxhOmZvbnQgc2NyaXB0PSJLbmRhIiB0eXBlZmFjZT0iVHVuZ2EiLz48YTpmb250IHNjcmlwdD0iR3VydSIgdHlwZWZhY2U9IlJhYXZpIi8+PGE6Zm9udCBzY3JpcHQ9IkNhbnMiIHR5cGVmYWNlPSJFdXBoZW1pYSIvPjxhOmZvbnQgc2NyaXB0PSJDaGVyIiB0eXBlZmFjZT0iUGxhbnRhZ2VuZXQgQ2hlcm9rZWUiLz48YTpmb250IHNjcmlwdD0iWWlpaSIgdHlwZWZhY2U9Ik1pY3Jvc29mdCBZaSBCYWl0aSIvPjxhOmZvbnQgc2NyaXB0PSJUaWJ0IiB0eXBlZmFjZT0iTWljcm9zb2Z0IEhpbWFsYXlhIi8+PGE6Zm9udCBzY3JpcHQ9IlRoYWEiIHR5cGVmYWNlPSJNViBCb2xpIi8+PGE6Zm9udCBzY3JpcHQ9IkRldmEiIHR5cGVmYWNlPSJNYW5nYWwiLz48YTpmb250IHNjcmlwdD0iVGVsdSIgdHlwZWZhY2U9IkdhdXRhbWkiLz48YTpmb250IHNjcmlwdD0iVGFtbCIgdHlwZWZhY2U9IkxhdGhhIi8+PGE6Zm9udCBzY3JpcHQ9IlN5cmMiIHR5cGVmYWNlPSJFc3RyYW5nZWxvIEVkZXNzYSIvPjxhOmZvbnQgc2NyaXB0PSJPcnlhIiB0eXBlZmFjZT0iS2FsaW5nYSIvPjxhOmZvbnQgc2NyaXB0PSJNbHltIiB0eXBlZmFjZT0iS2FydGlrYSIvPjxhOmZvbnQgc2NyaXB0PSJMYW9vIiB0eXBlZmFjZT0iRG9rQ2hhbXBhIi8+PGE6Zm9udCBzY3JpcHQ9IlNpbmgiIHR5cGVmYWNlPSJJc2tvb2xhIFBvdGEiLz48YTpmb250IHNjcmlwdD0iTW9uZyIgdHlwZWZhY2U9Ik1vbmdvbGlhbiBCYWl0aSIvPjxhOmZvbnQgc2NyaXB0PSJWaWV0IiB0eXBlZmFjZT0iQXJpYWwiLz48YTpmb250IHNjcmlwdD0iVWlnaCIgdHlwZWZhY2U9Ik1pY3Jvc29mdCBVaWdodXIiLz48YTpmb250IHNjcmlwdD0iR2VvciIgdHlwZWZhY2U9IlN5bGZhZW4iLz48L2E6bWlub3JGb250PjwvYTpmb250U2NoZW1lPjxhOmZtdFNjaGVtZSBuYW1lPSJPZmZpY2UiPjxhOmZpbGxTdHlsZUxzdD48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiLz48L2E6c29saWRGaWxsPjxhOmdyYWRGaWxsIHJvdFdpdGhTaGFwZT0iMSI+PGE6Z3NMc3Q+PGE6Z3MgcG9zPSIwIj48YTpzY2hlbWVDbHIgdmFsPSJwaENsciI+PGE6dGludCB2YWw9IjUwMDAwIi8+PGE6c2F0TW9kIHZhbD0iMzAwMDAwIi8+PC9hOnNjaGVtZUNscj48L2E6Z3M+PGE6Z3MgcG9zPSIzNTAwMCI+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiPjxhOnRpbnQgdmFsPSIzNzAwMCIvPjxhOnNhdE1vZCB2YWw9IjMwMDAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOmdzPjxhOmdzIHBvcz0iMTAwMDAwIj48YTpzY2hlbWVDbHIgdmFsPSJwaENsciI+PGE6dGludCB2YWw9IjE1MDAwIi8+PGE6c2F0TW9kIHZhbD0iMzUwMDAwIi8+PC9hOnNjaGVtZUNscj48L2E6Z3M+PC9hOmdzTHN0PjxhOmxpbiBhbmc9IjE2MjAwMDAwIiBzY2FsZWQ9IjEiLz48L2E6Z3JhZEZpbGw+PGE6Z3JhZEZpbGwgcm90V2l0aFNoYXBlPSIxIj48YTpnc0xzdD48YTpncyBwb3M9IjAiPjxhOnNjaGVtZUNsciB2YWw9InBoQ2xyIj48YTp0aW50IHZhbD0iMTAwMDAwIi8+PGE6c2hhZGUgdmFsPSIxMDAwMDAiLz48YTpzYXRNb2QgdmFsPSIxMzAwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpncz48YTpncyBwb3M9IjEwMDAwMCI+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiPjxhOnRpbnQgdmFsPSI1MDAwMCIvPjxhOnNoYWRlIHZhbD0iMTAwMDAwIi8+PGE6c2F0TW9kIHZhbD0iMzUwMDAwIi8+PC9hOnNjaGVtZUNscj48L2E6Z3M+PC9hOmdzTHN0PjxhOmxpbiBhbmc9IjE2MjAwMDAwIiBzY2FsZWQ9IjAiLz48L2E6Z3JhZEZpbGw+PC9hOmZpbGxTdHlsZUxzdD48YTpsblN0eWxlTHN0PjxhOmxuIHc9Ijk1MjUiIGNhcD0iZmxhdCIgY21wZD0ic25nIiBhbGduPSJjdHIiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJwaENsciI+PGE6c2hhZGUgdmFsPSI5NTAwMCIvPjxhOnNhdE1vZCB2YWw9IjEwNTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48YTpwcnN0RGFzaCB2YWw9InNvbGlkIi8+PC9hOmxuPjxhOmxuIHc9IjI1NDAwIiBjYXA9ImZsYXQiIGNtcGQ9InNuZyIgYWxnbj0iY3RyIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiLz48L2E6c29saWRGaWxsPjxhOnByc3REYXNoIHZhbD0ic29saWQiLz48L2E6bG4+PGE6bG4gdz0iMzgxMDAiIGNhcD0iZmxhdCIgY21wZD0ic25nIiBhbGduPSJjdHIiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJwaENsciIvPjwvYTpzb2xpZEZpbGw+PGE6cHJzdERhc2ggdmFsPSJzb2xpZCIvPjwvYTpsbj48L2E6bG5TdHlsZUxzdD48YTplZmZlY3RTdHlsZUxzdD48YTplZmZlY3RTdHlsZT48YTplZmZlY3RMc3Q+PGE6b3V0ZXJTaGR3IGJsdXJSYWQ9IjQwMDAwIiBkaXN0PSIyMDAwMCIgZGlyPSI1NDAwMDAwIiByb3RXaXRoU2hhcGU9IjAiPjxhOnNyZ2JDbHIgdmFsPSIwMDAwMDAiPjxhOmFscGhhIHZhbD0iMzgwMDAiLz48L2E6c3JnYkNscj48L2E6b3V0ZXJTaGR3PjwvYTplZmZlY3RMc3Q+PC9hOmVmZmVjdFN0eWxlPjxhOmVmZmVjdFN0eWxlPjxhOmVmZmVjdExzdD48YTpvdXRlclNoZHcgYmx1clJhZD0iNDAwMDAiIGRpc3Q9IjIzMDAwIiBkaXI9IjU0MDAwMDAiIHJvdFdpdGhTaGFwZT0iMCI+PGE6c3JnYkNsciB2YWw9IjAwMDAwMCI+PGE6YWxwaGEgdmFsPSIzNTAwMCIvPjwvYTpzcmdiQ2xyPjwvYTpvdXRlclNoZHc+PC9hOmVmZmVjdExzdD48L2E6ZWZmZWN0U3R5bGU+PGE6ZWZmZWN0U3R5bGU+PGE6ZWZmZWN0THN0PjxhOm91dGVyU2hkdyBibHVyUmFkPSI0MDAwMCIgZGlzdD0iMjMwMDAiIGRpcj0iNTQwMDAwMCIgcm90V2l0aFNoYXBlPSIwIj48YTpzcmdiQ2xyIHZhbD0iMDAwMDAwIj48YTphbHBoYSB2YWw9IjM1MDAwIi8+PC9hOnNyZ2JDbHI+PC9hOm91dGVyU2hkdz48L2E6ZWZmZWN0THN0PjxhOnNjZW5lM2Q+PGE6Y2FtZXJhIHByc3Q9Im9ydGhvZ3JhcGhpY0Zyb250Ij48YTpyb3QgbGF0PSIwIiBsb249IjAiIHJldj0iMCIvPjwvYTpjYW1lcmE+PGE6bGlnaHRSaWcgcmlnPSJ0aHJlZVB0IiBkaXI9InQiPjxhOnJvdCBsYXQ9IjAiIGxvbj0iMCIgcmV2PSIxMjAwMDAwIi8+PC9hOmxpZ2h0UmlnPjwvYTpzY2VuZTNkPjxhOnNwM2Q+PGE6YmV2ZWxUIHc9IjYzNTAwIiBoPSIyNTQwMCIvPjwvYTpzcDNkPjwvYTplZmZlY3RTdHlsZT48L2E6ZWZmZWN0U3R5bGVMc3Q+PGE6YmdGaWxsU3R5bGVMc3Q+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InBoQ2xyIi8+PC9hOnNvbGlkRmlsbD48YTpncmFkRmlsbCByb3RXaXRoU2hhcGU9IjEiPjxhOmdzTHN0PjxhOmdzIHBvcz0iMCI+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiPjxhOnRpbnQgdmFsPSI0MDAwMCIvPjxhOnNhdE1vZCB2YWw9IjM1MDAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOmdzPjxhOmdzIHBvcz0iNDAwMDAiPjxhOnNjaGVtZUNsciB2YWw9InBoQ2xyIj48YTp0aW50IHZhbD0iNDUwMDAiLz48YTpzaGFkZSB2YWw9Ijk5MDAwIi8+PGE6c2F0TW9kIHZhbD0iMzUwMDAwIi8+PC9hOnNjaGVtZUNscj48L2E6Z3M+PGE6Z3MgcG9zPSIxMDAwMDAiPjxhOnNjaGVtZUNsciB2YWw9InBoQ2xyIj48YTpzaGFkZSB2YWw9IjIwMDAwIi8+PGE6c2F0TW9kIHZhbD0iMjU1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6Z3M+PC9hOmdzTHN0PjxhOnBhdGggcGF0aD0iY2lyY2xlIj48YTpmaWxsVG9SZWN0IGw9IjUwMDAwIiB0PSItODAwMDAiIHI9IjUwMDAwIiBiPSIxODAwMDAiLz48L2E6cGF0aD48L2E6Z3JhZEZpbGw+PGE6Z3JhZEZpbGwgcm90V2l0aFNoYXBlPSIxIj48YTpnc0xzdD48YTpncyBwb3M9IjAiPjxhOnNjaGVtZUNsciB2YWw9InBoQ2xyIj48YTp0aW50IHZhbD0iODAwMDAiLz48YTpzYXRNb2QgdmFsPSIzMDAwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpncz48YTpncyBwb3M9IjEwMDAwMCI+PGE6c2NoZW1lQ2xyIHZhbD0icGhDbHIiPjxhOnNoYWRlIHZhbD0iMzAwMDAiLz48YTpzYXRNb2QgdmFsPSIyMDAwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpncz48L2E6Z3NMc3Q+PGE6cGF0aCBwYXRoPSJjaXJjbGUiPjxhOmZpbGxUb1JlY3QgbD0iNTAwMDAiIHQ9IjUwMDAwIiByPSI1MDAwMCIgYj0iNTAwMDAiLz48L2E6cGF0aD48L2E6Z3JhZEZpbGw+PC9hOmJnRmlsbFN0eWxlTHN0PjwvYTpmbXRTY2hlbWU+PC9hOnRoZW1lRWxlbWVudHM+PGE6b2JqZWN0RGVmYXVsdHM+PGE6c3BEZWY+PGE6c3BQci8+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6c3R5bGU+PGE6bG5SZWYgaWR4PSIxIj48YTpzY2hlbWVDbHIgdmFsPSJhY2NlbnQxIi8+PC9hOmxuUmVmPjxhOmZpbGxSZWYgaWR4PSIzIj48YTpzY2hlbWVDbHIgdmFsPSJhY2NlbnQxIi8+PC9hOmZpbGxSZWY+PGE6ZWZmZWN0UmVmIGlkeD0iMiI+PGE6c2NoZW1lQ2xyIHZhbD0iYWNjZW50MSIvPjwvYTplZmZlY3RSZWY+PGE6Zm9udFJlZiBpZHg9Im1pbm9yIj48YTpzY2hlbWVDbHIgdmFsPSJsdDEiLz48L2E6Zm9udFJlZj48L2E6c3R5bGU+PC9hOnNwRGVmPjxhOmxuRGVmPjxhOnNwUHIvPjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnN0eWxlPjxhOmxuUmVmIGlkeD0iMiI+PGE6c2NoZW1lQ2xyIHZhbD0iYWNjZW50MSIvPjwvYTpsblJlZj48YTpmaWxsUmVmIGlkeD0iMCI+PGE6c2NoZW1lQ2xyIHZhbD0iYWNjZW50MSIvPjwvYTpmaWxsUmVmPjxhOmVmZmVjdFJlZiBpZHg9IjEiPjxhOnNjaGVtZUNsciB2YWw9ImFjY2VudDEiLz48L2E6ZWZmZWN0UmVmPjxhOmZvbnRSZWYgaWR4PSJtaW5vciI+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOmZvbnRSZWY+PC9hOnN0eWxlPjwvYTpsbkRlZj48L2E6b2JqZWN0RGVmYXVsdHM+PGE6ZXh0cmFDbHJTY2hlbWVMc3QvPjwvYTp0aGVtZT4=","ppt/tableStyles.xml":"PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pg0KPGE6dGJsU3R5bGVMc3QgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIGRlZj0iezVDMjI1NDRBLTdFRTYtNDM0Mi1CMDQ4LTg1QkRDOUZEMUMzQX0iLz4=","ppt/slideMasters/slideMaster1.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRNYXN0ZXIgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iPjxwOmNTbGQ+PHA6Ymc+PHA6YmdSZWYgaWR4PSIxMDAxIj48YTpzY2hlbWVDbHIgdmFsPSJiZzEiLz48L3A6YmdSZWY+PC9wOmJnPjxwOnNwVHJlZT48cDpudkdycFNwUHI+PHA6Y052UHIgaWQ9IjEiIG5hbWU9IiIvPjxwOmNOdkdycFNwUHIvPjxwOm52UHIvPjwvcDpudkdycFNwUHI+PHA6Z3JwU3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIwIiB5PSIwIi8+PGE6ZXh0IGN4PSIwIiBjeT0iMCIvPjxhOmNoT2ZmIHg9IjAiIHk9IjAiLz48YTpjaEV4dCBjeD0iMCIgY3k9IjAiLz48L2E6eGZybT48L3A6Z3JwU3BQcj48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjIiIG5hbWU9IlRpdGxlIFBsYWNlaG9sZGVyIDEiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InRpdGxlIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjQ1NzIwMCIgeT0iMjc0NjM4Ii8+PGE6ZXh0IGN4PSI4MjI5NjAwIiBjeT0iMTE0MzAwMCIvPjwvYTp4ZnJtPjxhOnByc3RHZW9tIHByc3Q9InJlY3QiPjxhOmF2THN0Lz48L2E6cHJzdEdlb20+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciB2ZXJ0PSJob3J6IiBsSW5zPSI5MTQ0MCIgdElucz0iNDU3MjAiIHJJbnM9IjkxNDQwIiBiSW5zPSI0NTcyMCIgcnRsQ29sPSIwIiBhbmNob3I9ImN0ciI+PGE6bm9ybUF1dG9maXQvPjwvYTpib2R5UHI+PGE6bHN0U3R5bGUvPjxhOnA+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0aXRsZSBzdHlsZTwvYTp0PjwvYTpyPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjMiIG5hbWU9IlRleHQgUGxhY2Vob2xkZXIgMiIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iYm9keSIgaWR4PSIxIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjQ1NzIwMCIgeT0iMTYwMDIwMCIvPjxhOmV4dCBjeD0iODIyOTYwMCIgY3k9IjQ1MjU5NjMiLz48L2E6eGZybT48YTpwcnN0R2VvbSBwcnN0PSJyZWN0Ij48YTphdkxzdC8+PC9hOnByc3RHZW9tPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIgdmVydD0iaG9yeiIgbElucz0iOTE0NDAiIHRJbnM9IjQ1NzIwIiBySW5zPSI5MTQ0MCIgYklucz0iNDU3MjAiIHJ0bENvbD0iMCI+PGE6bm9ybUF1dG9maXQvPjwvYTpib2R5UHI+PGE6bHN0U3R5bGUvPjxhOnA+PGE6cFByIGx2bD0iMCIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGV4dCBzdHlsZXM8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjEiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlNlY29uZCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMiIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+VGhpcmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjMiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZvdXJ0aCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iNCIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+RmlmdGggbGV2ZWw8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI0IiBuYW1lPSJEYXRlIFBsYWNlaG9sZGVyIDMiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImR0IiBzej0iaGFsZiIgaWR4PSIyIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjQ1NzIwMCIgeT0iNjM1NjM1MCIvPjxhOmV4dCBjeD0iMjEzMzYwMCIgY3k9IjM2NTEyNSIvPjwvYTp4ZnJtPjxhOnByc3RHZW9tIHByc3Q9InJlY3QiPjxhOmF2THN0Lz48L2E6cHJzdEdlb20+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciB2ZXJ0PSJob3J6IiBsSW5zPSI5MTQ0MCIgdElucz0iNDU3MjAiIHJJbnM9IjkxNDQwIiBiSW5zPSI0NTcyMCIgcnRsQ29sPSIwIiBhbmNob3I9ImN0ciIvPjxhOmxzdFN0eWxlPjxhOmx2bDFwUHIgYWxnbj0ibCI+PGE6ZGVmUlByIHN6PSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIj48YTp0aW50IHZhbD0iNzUwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpzb2xpZEZpbGw+PC9hOmRlZlJQcj48L2E6bHZsMXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpmbGQgaWQ9Ins1QkNBRDA4NS1FOEE2LTg4NDUtQkQ0RS1DQjRDQ0EwNTlGQzR9IiB0eXBlPSJkYXRldGltZUZpZ3VyZU91dCI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+MS8yNy8xMzwvYTp0PjwvYTpmbGQ+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNSIgbmFtZT0iRm9vdGVyIFBsYWNlaG9sZGVyIDQiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImZ0ciIgc3o9InF1YXJ0ZXIiIGlkeD0iMyIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIzMTI0MjAwIiB5PSI2MzU2MzUwIi8+PGE6ZXh0IGN4PSIyODk1NjAwIiBjeT0iMzY1MTI1Ii8+PC9hOnhmcm0+PGE6cHJzdEdlb20gcHJzdD0icmVjdCI+PGE6YXZMc3QvPjwvYTpwcnN0R2VvbT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByIHZlcnQ9ImhvcnoiIGxJbnM9IjkxNDQwIiB0SW5zPSI0NTcyMCIgcklucz0iOTE0NDAiIGJJbnM9IjQ1NzIwIiBydGxDb2w9IjAiIGFuY2hvcj0iY3RyIi8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBhbGduPSJjdHIiPjxhOmRlZlJQciBzej0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSI+PGE6dGludCB2YWw9Ijc1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6c29saWRGaWxsPjwvYTpkZWZSUHI+PC9hOmx2bDFwUHI+PC9hOmxzdFN0eWxlPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNiIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDUiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iNCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI2NTUzMjAwIiB5PSI2MzU2MzUwIi8+PGE6ZXh0IGN4PSIyMTMzNjAwIiBjeT0iMzY1MTI1Ii8+PC9hOnhmcm0+PGE6cHJzdEdlb20gcHJzdD0icmVjdCI+PGE6YXZMc3QvPjwvYTpwcnN0R2VvbT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByIHZlcnQ9ImhvcnoiIGxJbnM9IjkxNDQwIiB0SW5zPSI0NTcyMCIgcklucz0iOTE0NDAiIGJJbnM9IjQ1NzIwIiBydGxDb2w9IjAiIGFuY2hvcj0iY3RyIi8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBhbGduPSJyIj48YTpkZWZSUHIgc3o9IjEyMDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmwxcFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjIyMDk5Nzc1MTkiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwIGJnMT0ibHQxIiB0eDE9ImRrMSIgYmcyPSJsdDIiIHR4Mj0iZGsyIiBhY2NlbnQxPSJhY2NlbnQxIiBhY2NlbnQyPSJhY2NlbnQyIiBhY2NlbnQzPSJhY2NlbnQzIiBhY2NlbnQ0PSJhY2NlbnQ0IiBhY2NlbnQ1PSJhY2NlbnQ1IiBhY2NlbnQ2PSJhY2NlbnQ2IiBobGluaz0iaGxpbmsiIGZvbEhsaW5rPSJmb2xIbGluayIvPjxwOnNsZExheW91dElkTHN0PjxwOnNsZExheW91dElkIGlkPSIyMTQ3NDgzNjQ5IiByOmlkPSJySWQxIi8+PHA6c2xkTGF5b3V0SWQgaWQ9IjIxNDc0ODM2NTAiIHI6aWQ9InJJZDIiLz48cDpzbGRMYXlvdXRJZCBpZD0iMjE0NzQ4MzY1MSIgcjppZD0icklkMyIvPjxwOnNsZExheW91dElkIGlkPSIyMTQ3NDgzNjUyIiByOmlkPSJySWQ0Ii8+PHA6c2xkTGF5b3V0SWQgaWQ9IjIxNDc0ODM2NTMiIHI6aWQ9InJJZDUiLz48cDpzbGRMYXlvdXRJZCBpZD0iMjE0NzQ4MzY1NCIgcjppZD0icklkNiIvPjxwOnNsZExheW91dElkIGlkPSIyMTQ3NDgzNjU1IiByOmlkPSJySWQ3Ii8+PHA6c2xkTGF5b3V0SWQgaWQ9IjIxNDc0ODM2NTYiIHI6aWQ9InJJZDgiLz48cDpzbGRMYXlvdXRJZCBpZD0iMjE0NzQ4MzY1NyIgcjppZD0icklkOSIvPjxwOnNsZExheW91dElkIGlkPSIyMTQ3NDgzNjU4IiByOmlkPSJySWQxMCIvPjxwOnNsZExheW91dElkIGlkPSIyMTQ3NDgzNjU5IiByOmlkPSJySWQxMSIvPjwvcDpzbGRMYXlvdXRJZExzdD48cDp0eFN0eWxlcz48cDp0aXRsZVN0eWxlPjxhOmx2bDFwUHIgYWxnbj0iY3RyIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjAiLz48L2E6c3BjQmVmPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSI0NDAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21qLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittai1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbWotY3MiLz48L2E6ZGVmUlByPjwvYTpsdmwxcFByPjwvcDp0aXRsZVN0eWxlPjxwOmJvZHlTdHlsZT48YTpsdmwxcFByIG1hckw9IjM0MjkwMCIgaW5kZW50PSItMzQyOTAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjIwMDAwIi8+PC9hOnNwY0JlZj48YTpidUZvbnQgdHlwZWZhY2U9IkFyaWFsIi8+PGE6YnVDaGFyIGNoYXI9IuKAoiIvPjxhOmRlZlJQciBzej0iMzIwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsMXBQcj48YTpsdmwycFByIG1hckw9Ijc0Mjk1MCIgaW5kZW50PSItMjg1NzUwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjIwMDAwIi8+PC9hOnNwY0JlZj48YTpidUZvbnQgdHlwZWZhY2U9IkFyaWFsIi8+PGE6YnVDaGFyIGNoYXI9IuKAkyIvPjxhOmRlZlJQciBzej0iMjgwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsMnBQcj48YTpsdmwzcFByIG1hckw9IjExNDMwMDAiIGluZGVudD0iLTIyODYwMCIgYWxnbj0ibCIgZGVmVGFiU3o9IjQ1NzIwMCIgcnRsPSIwIiBlYUxuQnJrPSIxIiBsYXRpbkxuQnJrPSIwIiBoYW5naW5nUHVuY3Q9IjEiPjxhOnNwY0JlZj48YTpzcGNQY3QgdmFsPSIyMDAwMCIvPjwvYTpzcGNCZWY+PGE6YnVGb250IHR5cGVmYWNlPSJBcmlhbCIvPjxhOmJ1Q2hhciBjaGFyPSLigKIiLz48YTpkZWZSUHIgc3o9IjI0MDAiIGtlcm49IjEyMDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiLz48L2E6c29saWRGaWxsPjxhOmxhdGluIHR5cGVmYWNlPSIrbW4tbHQiLz48YTplYSB0eXBlZmFjZT0iK21uLWVhIi8+PGE6Y3MgdHlwZWZhY2U9Iittbi1jcyIvPjwvYTpkZWZSUHI+PC9hOmx2bDNwUHI+PGE6bHZsNHBQciBtYXJMPSIxNjAwMjAwIiBpbmRlbnQ9Ii0yMjg2MDAiIGFsZ249ImwiIGRlZlRhYlN6PSI0NTcyMDAiIHJ0bD0iMCIgZWFMbkJyaz0iMSIgbGF0aW5MbkJyaz0iMCIgaGFuZ2luZ1B1bmN0PSIxIj48YTpzcGNCZWY+PGE6c3BjUGN0IHZhbD0iMjAwMDAiLz48L2E6c3BjQmVmPjxhOmJ1Rm9udCB0eXBlZmFjZT0iQXJpYWwiLz48YTpidUNoYXIgY2hhcj0i4oCTIi8+PGE6ZGVmUlByIHN6PSIyMDAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmw0cFByPjxhOmx2bDVwUHIgbWFyTD0iMjA1NzQwMCIgaW5kZW50PSItMjI4NjAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjIwMDAwIi8+PC9hOnNwY0JlZj48YTpidUZvbnQgdHlwZWZhY2U9IkFyaWFsIi8+PGE6YnVDaGFyIGNoYXI9IsK7Ii8+PGE6ZGVmUlByIHN6PSIyMDAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmw1cFByPjxhOmx2bDZwUHIgbWFyTD0iMjUxNDYwMCIgaW5kZW50PSItMjI4NjAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjIwMDAwIi8+PC9hOnNwY0JlZj48YTpidUZvbnQgdHlwZWZhY2U9IkFyaWFsIi8+PGE6YnVDaGFyIGNoYXI9IuKAoiIvPjxhOmRlZlJQciBzej0iMjAwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsNnBQcj48YTpsdmw3cFByIG1hckw9IjI5NzE4MDAiIGluZGVudD0iLTIyODYwMCIgYWxnbj0ibCIgZGVmVGFiU3o9IjQ1NzIwMCIgcnRsPSIwIiBlYUxuQnJrPSIxIiBsYXRpbkxuQnJrPSIwIiBoYW5naW5nUHVuY3Q9IjEiPjxhOnNwY0JlZj48YTpzcGNQY3QgdmFsPSIyMDAwMCIvPjwvYTpzcGNCZWY+PGE6YnVGb250IHR5cGVmYWNlPSJBcmlhbCIvPjxhOmJ1Q2hhciBjaGFyPSLigKIiLz48YTpkZWZSUHIgc3o9IjIwMDAiIGtlcm49IjEyMDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiLz48L2E6c29saWRGaWxsPjxhOmxhdGluIHR5cGVmYWNlPSIrbW4tbHQiLz48YTplYSB0eXBlZmFjZT0iK21uLWVhIi8+PGE6Y3MgdHlwZWZhY2U9Iittbi1jcyIvPjwvYTpkZWZSUHI+PC9hOmx2bDdwUHI+PGE6bHZsOHBQciBtYXJMPSIzNDI5MDAwIiBpbmRlbnQ9Ii0yMjg2MDAiIGFsZ249ImwiIGRlZlRhYlN6PSI0NTcyMDAiIHJ0bD0iMCIgZWFMbkJyaz0iMSIgbGF0aW5MbkJyaz0iMCIgaGFuZ2luZ1B1bmN0PSIxIj48YTpzcGNCZWY+PGE6c3BjUGN0IHZhbD0iMjAwMDAiLz48L2E6c3BjQmVmPjxhOmJ1Rm9udCB0eXBlZmFjZT0iQXJpYWwiLz48YTpidUNoYXIgY2hhcj0i4oCiIi8+PGE6ZGVmUlByIHN6PSIyMDAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmw4cFByPjxhOmx2bDlwUHIgbWFyTD0iMzg4NjIwMCIgaW5kZW50PSItMjI4NjAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6c3BjQmVmPjxhOnNwY1BjdCB2YWw9IjIwMDAwIi8+PC9hOnNwY0JlZj48YTpidUZvbnQgdHlwZWZhY2U9IkFyaWFsIi8+PGE6YnVDaGFyIGNoYXI9IuKAoiIvPjxhOmRlZlJQciBzej0iMjAwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsOXBQcj48L3A6Ym9keVN0eWxlPjxwOm90aGVyU3R5bGU+PGE6ZGVmUFByPjxhOmRlZlJQciBsYW5nPSJlbi1VUyIvPjwvYTpkZWZQUHI+PGE6bHZsMXBQciBtYXJMPSIwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6ZGVmUlByIHN6PSIxODAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmwxcFByPjxhOmx2bDJwUHIgbWFyTD0iNDU3MjAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6ZGVmUlByIHN6PSIxODAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmwycFByPjxhOmx2bDNwUHIgbWFyTD0iOTE0NDAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6ZGVmUlByIHN6PSIxODAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmwzcFByPjxhOmx2bDRwUHIgbWFyTD0iMTM3MTYwMCIgYWxnbj0ibCIgZGVmVGFiU3o9IjQ1NzIwMCIgcnRsPSIwIiBlYUxuQnJrPSIxIiBsYXRpbkxuQnJrPSIwIiBoYW5naW5nUHVuY3Q9IjEiPjxhOmRlZlJQciBzej0iMTgwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsNHBQcj48YTpsdmw1cFByIG1hckw9IjE4Mjg4MDAiIGFsZ249ImwiIGRlZlRhYlN6PSI0NTcyMDAiIHJ0bD0iMCIgZWFMbkJyaz0iMSIgbGF0aW5MbkJyaz0iMCIgaGFuZ2luZ1B1bmN0PSIxIj48YTpkZWZSUHIgc3o9IjE4MDAiIGtlcm49IjEyMDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiLz48L2E6c29saWRGaWxsPjxhOmxhdGluIHR5cGVmYWNlPSIrbW4tbHQiLz48YTplYSB0eXBlZmFjZT0iK21uLWVhIi8+PGE6Y3MgdHlwZWZhY2U9Iittbi1jcyIvPjwvYTpkZWZSUHI+PC9hOmx2bDVwUHI+PGE6bHZsNnBQciBtYXJMPSIyMjg2MDAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6ZGVmUlByIHN6PSIxODAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmw2cFByPjxhOmx2bDdwUHIgbWFyTD0iMjc0MzIwMCIgYWxnbj0ibCIgZGVmVGFiU3o9IjQ1NzIwMCIgcnRsPSIwIiBlYUxuQnJrPSIxIiBsYXRpbkxuQnJrPSIwIiBoYW5naW5nUHVuY3Q9IjEiPjxhOmRlZlJQciBzej0iMTgwMCIga2Vybj0iMTIwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSIvPjwvYTpzb2xpZEZpbGw+PGE6bGF0aW4gdHlwZWZhY2U9Iittbi1sdCIvPjxhOmVhIHR5cGVmYWNlPSIrbW4tZWEiLz48YTpjcyB0eXBlZmFjZT0iK21uLWNzIi8+PC9hOmRlZlJQcj48L2E6bHZsN3BQcj48YTpsdmw4cFByIG1hckw9IjMyMDA0MDAiIGFsZ249ImwiIGRlZlRhYlN6PSI0NTcyMDAiIHJ0bD0iMCIgZWFMbkJyaz0iMSIgbGF0aW5MbkJyaz0iMCIgaGFuZ2luZ1B1bmN0PSIxIj48YTpkZWZSUHIgc3o9IjE4MDAiIGtlcm49IjEyMDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiLz48L2E6c29saWRGaWxsPjxhOmxhdGluIHR5cGVmYWNlPSIrbW4tbHQiLz48YTplYSB0eXBlZmFjZT0iK21uLWVhIi8+PGE6Y3MgdHlwZWZhY2U9Iittbi1jcyIvPjwvYTpkZWZSUHI+PC9hOmx2bDhwUHI+PGE6bHZsOXBQciBtYXJMPSIzNjU3NjAwIiBhbGduPSJsIiBkZWZUYWJTej0iNDU3MjAwIiBydGw9IjAiIGVhTG5Ccms9IjEiIGxhdGluTG5Ccms9IjAiIGhhbmdpbmdQdW5jdD0iMSI+PGE6ZGVmUlByIHN6PSIxODAwIiBrZXJuPSIxMjAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIi8+PC9hOnNvbGlkRmlsbD48YTpsYXRpbiB0eXBlZmFjZT0iK21uLWx0Ii8+PGE6ZWEgdHlwZWZhY2U9Iittbi1lYSIvPjxhOmNzIHR5cGVmYWNlPSIrbW4tY3MiLz48L2E6ZGVmUlByPjwvYTpsdmw5cFByPjwvcDpvdGhlclN0eWxlPjwvcDp0eFN0eWxlcz48L3A6c2xkTWFzdGVyPg==","ppt/slideMasters/_rels/slideMaster1.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTGF5b3V0IiBUYXJnZXQ9Ii4uL3NsaWRlTGF5b3V0cy9zbGlkZUxheW91dDEueG1sIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkMiIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zbGlkZUxheW91dCIgVGFyZ2V0PSIuLi9zbGlkZUxheW91dHMvc2xpZGVMYXlvdXQyLnhtbCIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDMiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvc2xpZGVMYXlvdXQiIFRhcmdldD0iLi4vc2xpZGVMYXlvdXRzL3NsaWRlTGF5b3V0My54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQ0IiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTGF5b3V0IiBUYXJnZXQ9Ii4uL3NsaWRlTGF5b3V0cy9zbGlkZUxheW91dDQueG1sIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkNSIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zbGlkZUxheW91dCIgVGFyZ2V0PSIuLi9zbGlkZUxheW91dHMvc2xpZGVMYXlvdXQ1LnhtbCIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDYiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvc2xpZGVMYXlvdXQiIFRhcmdldD0iLi4vc2xpZGVMYXlvdXRzL3NsaWRlTGF5b3V0Ni54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQ3IiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTGF5b3V0IiBUYXJnZXQ9Ii4uL3NsaWRlTGF5b3V0cy9zbGlkZUxheW91dDcueG1sIi8+PFJlbGF0aW9uc2hpcCBJZD0icklkOCIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zbGlkZUxheW91dCIgVGFyZ2V0PSIuLi9zbGlkZUxheW91dHMvc2xpZGVMYXlvdXQ4LnhtbCIvPjxSZWxhdGlvbnNoaXAgSWQ9InJJZDkiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvc2xpZGVMYXlvdXQiIFRhcmdldD0iLi4vc2xpZGVMYXlvdXRzL3NsaWRlTGF5b3V0OS54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQxMCIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zbGlkZUxheW91dCIgVGFyZ2V0PSIuLi9zbGlkZUxheW91dHMvc2xpZGVMYXlvdXQxMC54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQxMSIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zbGlkZUxheW91dCIgVGFyZ2V0PSIuLi9zbGlkZUxheW91dHMvc2xpZGVMYXlvdXQxMS54bWwiLz48UmVsYXRpb25zaGlwIElkPSJySWQxMiIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy90aGVtZSIgVGFyZ2V0PSIuLi90aGVtZS90aGVtZTEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout11.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InZlcnRUaXRsZUFuZFR4IiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJWZXJ0aWNhbCBUaXRsZSBhbmQgVGV4dCI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iVmVydGljYWwgVGl0bGUgMSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0idGl0bGUiIG9yaWVudD0idmVydCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI2NjI5NDAwIiB5PSIyNzQ2MzgiLz48YTpleHQgY3g9IjIwNTc0MDAiIGN5PSI1ODUxNTI1Ii8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciB2ZXJ0PSJlYVZlcnQiLz48YTpsc3RTdHlsZS8+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iVmVydGljYWwgVGV4dCBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJib2R5IiBvcmllbnQ9InZlcnQiIGlkeD0iMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI0NTcyMDAiIHk9IjI3NDYzOCIvPjxhOmV4dCBjeD0iNjAxOTgwMCIgY3k9IjU4NTE1MjUiLz48L2E6eGZybT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByIHZlcnQ9ImVhVmVydCIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIxIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5TZWNvbmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjIiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlRoaXJkIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIzIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5Gb3VydGggbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjQiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZpZnRoIGxldmVsPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNCIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciAzIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI1IiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgNCIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNiIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDUiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjM2MTIyMjM3OTIiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwT3ZyPjxhOm1hc3RlckNsck1hcHBpbmcvPjwvcDpjbHJNYXBPdnI+PC9wOnNsZExheW91dD4=","ppt/slideLayouts/_rels/slideLayout11.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout1.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InRpdGxlIiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJUaXRsZSBTbGlkZSI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iVGl0bGUgMSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iY3RyVGl0bGUiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHI+PGE6eGZybT48YTpvZmYgeD0iNjg1ODAwIiB5PSIyMTMwNDI1Ii8+PGE6ZXh0IGN4PSI3NzcyNDAwIiBjeT0iMTQ3MDAyNSIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGl0bGUgc3R5bGU8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIzIiBuYW1lPSJTdWJ0aXRsZSAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJzdWJUaXRsZSIgaWR4PSIxIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjEzNzE2MDAiIHk9IjM4ODYyMDAiLz48YTpleHQgY3g9IjY0MDA4MDAiIGN5PSIxNzUyNjAwIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBtYXJMPSIwIiBpbmRlbnQ9IjAiIGFsZ249ImN0ciI+PGE6YnVOb25lLz48YTpkZWZSUHI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSI+PGE6dGludCB2YWw9Ijc1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6c29saWRGaWxsPjwvYTpkZWZSUHI+PC9hOmx2bDFwUHI+PGE6bHZsMnBQciBtYXJMPSI0NTcyMDAiIGluZGVudD0iMCIgYWxnbj0iY3RyIj48YTpidU5vbmUvPjxhOmRlZlJQcj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIj48YTp0aW50IHZhbD0iNzUwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpzb2xpZEZpbGw+PC9hOmRlZlJQcj48L2E6bHZsMnBQcj48YTpsdmwzcFByIG1hckw9IjkxNDQwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmwzcFByPjxhOmx2bDRwUHIgbWFyTD0iMTM3MTYwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw0cFByPjxhOmx2bDVwUHIgbWFyTD0iMTgyODgwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw1cFByPjxhOmx2bDZwUHIgbWFyTD0iMjI4NjAwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw2cFByPjxhOmx2bDdwUHIgbWFyTD0iMjc0MzIwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw3cFByPjxhOmx2bDhwUHIgbWFyTD0iMzIwMDQwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw4cFByPjxhOmx2bDlwUHIgbWFyTD0iMzY1NzYwMCIgaW5kZW50PSIwIiBhbGduPSJjdHIiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgc3VidGl0bGUgc3R5bGU8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI0IiBuYW1lPSJEYXRlIFBsYWNlaG9sZGVyIDMiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImR0IiBzej0iaGFsZiIgaWR4PSIxMCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7NUJDQUQwODUtRThBNi04ODQ1LUJENEUtQ0I0Q0NBMDU5RkM0fSIgdHlwZT0iZGF0ZXRpbWVGaWd1cmVPdXQiPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PjEvMjcvMTM8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjUiIG5hbWU9IkZvb3RlciBQbGFjZWhvbGRlciA0Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJmdHIiIHN6PSJxdWFydGVyIiBpZHg9IjExIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI2IiBuYW1lPSJTbGlkZSBOdW1iZXIgUGxhY2Vob2xkZXIgNSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0ic2xkTnVtIiBzej0icXVhcnRlciIgaWR4PSIxMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7QzFGRjZEQTktMDA4Ri04QjQ4LTkyQTYtQjY1MjI5ODQ3OEJGfSIgdHlwZT0ic2xpZGVudW0iPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PuKAuSPigLo8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48L3A6c3BUcmVlPjxwOmV4dExzdD48cDpleHQgdXJpPSJ7QkI5NjJDOEItQjE0Ri00RDk3LUFGNjUtRjUzNDRDQjhBQzNFfSI+PHAxNDpjcmVhdGlvbklkIHhtbG5zOnAxND0iaHR0cDovL3NjaGVtYXMubWljcm9zb2Z0LmNvbS9vZmZpY2UvcG93ZXJwb2ludC8yMDEwL21haW4iIHZhbD0iMzE2ODA3NTU4MyIvPjwvcDpleHQ+PC9wOmV4dExzdD48L3A6Y1NsZD48cDpjbHJNYXBPdnI+PGE6bWFzdGVyQ2xyTWFwcGluZy8+PC9wOmNsck1hcE92cj48L3A6c2xkTGF5b3V0Pg==","ppt/slideLayouts/_rels/slideLayout1.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout2.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9Im9iaiIgcHJlc2VydmU9IjEiPjxwOmNTbGQgbmFtZT0iVGl0bGUgYW5kIENvbnRlbnQiPjxwOnNwVHJlZT48cDpudkdycFNwUHI+PHA6Y052UHIgaWQ9IjEiIG5hbWU9IiIvPjxwOmNOdkdycFNwUHIvPjxwOm52UHIvPjwvcDpudkdycFNwUHI+PHA6Z3JwU3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIwIiB5PSIwIi8+PGE6ZXh0IGN4PSIwIiBjeT0iMCIvPjxhOmNoT2ZmIHg9IjAiIHk9IjAiLz48YTpjaEV4dCBjeD0iMCIgY3k9IjAiLz48L2E6eGZybT48L3A6Z3JwU3BQcj48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjIiIG5hbWU9IlRpdGxlIDEiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InRpdGxlIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iQ29udGVudCBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCBpZHg9IjEiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIxIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5TZWNvbmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjIiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlRoaXJkIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIzIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5Gb3VydGggbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjQiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZpZnRoIGxldmVsPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNCIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciAzIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI1IiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgNCIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNiIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDUiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjI2MTQzMTQyNTgiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwT3ZyPjxhOm1hc3RlckNsck1hcHBpbmcvPjwvcDpjbHJNYXBPdnI+PC9wOnNsZExheW91dD4=","ppt/slideLayouts/_rels/slideLayout2.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout3.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InNlY0hlYWQiIHByZXNlcnZlPSIxIj48cDpjU2xkIG5hbWU9IlNlY3Rpb24gSGVhZGVyIj48cDpzcFRyZWU+PHA6bnZHcnBTcFByPjxwOmNOdlByIGlkPSIxIiBuYW1lPSIiLz48cDpjTnZHcnBTcFByLz48cDpudlByLz48L3A6bnZHcnBTcFByPjxwOmdycFNwUHI+PGE6eGZybT48YTpvZmYgeD0iMCIgeT0iMCIvPjxhOmV4dCBjeD0iMCIgY3k9IjAiLz48YTpjaE9mZiB4PSIwIiB5PSIwIi8+PGE6Y2hFeHQgY3g9IjAiIGN5PSIwIi8+PC9hOnhmcm0+PC9wOmdycFNwUHI+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIyIiBuYW1lPSJUaXRsZSAxIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJ0aXRsZSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI3MjIzMTMiIHk9IjQ0MDY5MDAiLz48YTpleHQgY3g9Ijc3NzI0MDAiIGN5PSIxMzYyMDc1Ii8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciBhbmNob3I9InQiLz48YTpsc3RTdHlsZT48YTpsdmwxcFByIGFsZ249ImwiPjxhOmRlZlJQciBzej0iNDAwMCIgYj0iMSIgY2FwPSJhbGwiLz48L2E6bHZsMXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iVGV4dCBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJib2R5IiBpZHg9IjEiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHI+PGE6eGZybT48YTpvZmYgeD0iNzIyMzEzIiB5PSIyOTA2NzEzIi8+PGE6ZXh0IGN4PSI3NzcyNDAwIiBjeT0iMTUwMDE4NyIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIgYW5jaG9yPSJiIi8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBtYXJMPSIwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIyMDAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIj48YTp0aW50IHZhbD0iNzUwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpzb2xpZEZpbGw+PC9hOmRlZlJQcj48L2E6bHZsMXBQcj48YTpsdmwycFByIG1hckw9IjQ1NzIwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMTgwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSI+PGE6dGludCB2YWw9Ijc1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6c29saWRGaWxsPjwvYTpkZWZSUHI+PC9hOmx2bDJwUHI+PGE6bHZsM3BQciBtYXJMPSI5MTQ0MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmwzcFByPjxhOmx2bDRwUHIgbWFyTD0iMTM3MTYwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMTQwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSI+PGE6dGludCB2YWw9Ijc1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6c29saWRGaWxsPjwvYTpkZWZSUHI+PC9hOmx2bDRwUHI+PGE6bHZsNXBQciBtYXJMPSIxODI4ODAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNDAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIj48YTp0aW50IHZhbD0iNzUwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpzb2xpZEZpbGw+PC9hOmRlZlJQcj48L2E6bHZsNXBQcj48YTpsdmw2cFByIG1hckw9IjIyODYwMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE0MDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw2cFByPjxhOmx2bDdwUHIgbWFyTD0iMjc0MzIwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMTQwMCI+PGE6c29saWRGaWxsPjxhOnNjaGVtZUNsciB2YWw9InR4MSI+PGE6dGludCB2YWw9Ijc1MDAwIi8+PC9hOnNjaGVtZUNscj48L2E6c29saWRGaWxsPjwvYTpkZWZSUHI+PC9hOmx2bDdwUHI+PGE6bHZsOHBQciBtYXJMPSIzMjAwNDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNDAwIj48YTpzb2xpZEZpbGw+PGE6c2NoZW1lQ2xyIHZhbD0idHgxIj48YTp0aW50IHZhbD0iNzUwMDAiLz48L2E6c2NoZW1lQ2xyPjwvYTpzb2xpZEZpbGw+PC9hOmRlZlJQcj48L2E6bHZsOHBQcj48YTpsdmw5cFByIG1hckw9IjM2NTc2MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE0MDAiPjxhOnNvbGlkRmlsbD48YTpzY2hlbWVDbHIgdmFsPSJ0eDEiPjxhOnRpbnQgdmFsPSI3NTAwMCIvPjwvYTpzY2hlbWVDbHI+PC9hOnNvbGlkRmlsbD48L2E6ZGVmUlByPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI0IiBuYW1lPSJEYXRlIFBsYWNlaG9sZGVyIDMiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImR0IiBzej0iaGFsZiIgaWR4PSIxMCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7NUJDQUQwODUtRThBNi04ODQ1LUJENEUtQ0I0Q0NBMDU5RkM0fSIgdHlwZT0iZGF0ZXRpbWVGaWd1cmVPdXQiPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PjEvMjcvMTM8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjUiIG5hbWU9IkZvb3RlciBQbGFjZWhvbGRlciA0Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJmdHIiIHN6PSJxdWFydGVyIiBpZHg9IjExIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI2IiBuYW1lPSJTbGlkZSBOdW1iZXIgUGxhY2Vob2xkZXIgNSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0ic2xkTnVtIiBzej0icXVhcnRlciIgaWR4PSIxMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7QzFGRjZEQTktMDA4Ri04QjQ4LTkyQTYtQjY1MjI5ODQ3OEJGfSIgdHlwZT0ic2xpZGVudW0iPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PuKAuSPigLo8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48L3A6c3BUcmVlPjxwOmV4dExzdD48cDpleHQgdXJpPSJ7QkI5NjJDOEItQjE0Ri00RDk3LUFGNjUtRjUzNDRDQjhBQzNFfSI+PHAxNDpjcmVhdGlvbklkIHhtbG5zOnAxND0iaHR0cDovL3NjaGVtYXMubWljcm9zb2Z0LmNvbS9vZmZpY2UvcG93ZXJwb2ludC8yMDEwL21haW4iIHZhbD0iOTYwNjQ4Mzc1Ii8+PC9wOmV4dD48L3A6ZXh0THN0PjwvcDpjU2xkPjxwOmNsck1hcE92cj48YTptYXN0ZXJDbHJNYXBwaW5nLz48L3A6Y2xyTWFwT3ZyPjwvcDpzbGRMYXlvdXQ+","ppt/slideLayouts/_rels/slideLayout3.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout4.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InR3b09iaiIgcHJlc2VydmU9IjEiPjxwOmNTbGQgbmFtZT0iVHdvIENvbnRlbnQiPjxwOnNwVHJlZT48cDpudkdycFNwUHI+PHA6Y052UHIgaWQ9IjEiIG5hbWU9IiIvPjxwOmNOdkdycFNwUHIvPjxwOm52UHIvPjwvcDpudkdycFNwUHI+PHA6Z3JwU3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIwIiB5PSIwIi8+PGE6ZXh0IGN4PSIwIiBjeT0iMCIvPjxhOmNoT2ZmIHg9IjAiIHk9IjAiLz48YTpjaEV4dCBjeD0iMCIgY3k9IjAiLz48L2E6eGZybT48L3A6Z3JwU3BQcj48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjIiIG5hbWU9IlRpdGxlIDEiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InRpdGxlIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iQ29udGVudCBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCBzej0iaGFsZiIgaWR4PSIxIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjQ1NzIwMCIgeT0iMTYwMDIwMCIvPjxhOmV4dCBjeD0iNDAzODYwMCIgY3k9IjQ1MjU5NjMiLz48L2E6eGZybT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZT48YTpsdmwxcFByPjxhOmRlZlJQciBzej0iMjgwMCIvPjwvYTpsdmwxcFByPjxhOmx2bDJwUHI+PGE6ZGVmUlByIHN6PSIyNDAwIi8+PC9hOmx2bDJwUHI+PGE6bHZsM3BQcj48YTpkZWZSUHIgc3o9IjIwMDAiLz48L2E6bHZsM3BQcj48YTpsdmw0cFByPjxhOmRlZlJQciBzej0iMTgwMCIvPjwvYTpsdmw0cFByPjxhOmx2bDVwUHI+PGE6ZGVmUlByIHN6PSIxODAwIi8+PC9hOmx2bDVwUHI+PGE6bHZsNnBQcj48YTpkZWZSUHIgc3o9IjE4MDAiLz48L2E6bHZsNnBQcj48YTpsdmw3cFByPjxhOmRlZlJQciBzej0iMTgwMCIvPjwvYTpsdmw3cFByPjxhOmx2bDhwUHI+PGE6ZGVmUlByIHN6PSIxODAwIi8+PC9hOmx2bDhwUHI+PGE6bHZsOXBQcj48YTpkZWZSUHIgc3o9IjE4MDAiLz48L2E6bHZsOXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpwUHIgbHZsPSIwIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0ZXh0IHN0eWxlczwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMSIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+U2Vjb25kIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIyIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5UaGlyZCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMyIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Rm91cnRoIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSI0Ii8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5GaWZ0aCBsZXZlbDwvYTp0PjwvYTpyPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjQiIG5hbWU9IkNvbnRlbnQgUGxhY2Vob2xkZXIgMyIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggc3o9ImhhbGYiIGlkeD0iMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI0NjQ4MjAwIiB5PSIxNjAwMjAwIi8+PGE6ZXh0IGN4PSI0MDM4NjAwIiBjeT0iNDUyNTk2MyIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlPjxhOmx2bDFwUHI+PGE6ZGVmUlByIHN6PSIyODAwIi8+PC9hOmx2bDFwUHI+PGE6bHZsMnBQcj48YTpkZWZSUHIgc3o9IjI0MDAiLz48L2E6bHZsMnBQcj48YTpsdmwzcFByPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmwzcFByPjxhOmx2bDRwUHI+PGE6ZGVmUlByIHN6PSIxODAwIi8+PC9hOmx2bDRwUHI+PGE6bHZsNXBQcj48YTpkZWZSUHIgc3o9IjE4MDAiLz48L2E6bHZsNXBQcj48YTpsdmw2cFByPjxhOmRlZlJQciBzej0iMTgwMCIvPjwvYTpsdmw2cFByPjxhOmx2bDdwUHI+PGE6ZGVmUlByIHN6PSIxODAwIi8+PC9hOmx2bDdwUHI+PGE6bHZsOHBQcj48YTpkZWZSUHIgc3o9IjE4MDAiLz48L2E6bHZsOHBQcj48YTpsdmw5cFByPjxhOmRlZlJQciBzej0iMTgwMCIvPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIxIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5TZWNvbmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjIiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlRoaXJkIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIzIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5Gb3VydGggbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjQiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZpZnRoIGxldmVsPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNSIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciA0Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI2IiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgNSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNyIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDYiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjI3ODIyNDQ5NDciLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwT3ZyPjxhOm1hc3RlckNsck1hcHBpbmcvPjwvcDpjbHJNYXBPdnI+PC9wOnNsZExheW91dD4=","ppt/slideLayouts/_rels/slideLayout4.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout5.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InR3b1R4VHdvT2JqIiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJDb21wYXJpc29uIj48cDpzcFRyZWU+PHA6bnZHcnBTcFByPjxwOmNOdlByIGlkPSIxIiBuYW1lPSIiLz48cDpjTnZHcnBTcFByLz48cDpudlByLz48L3A6bnZHcnBTcFByPjxwOmdycFNwUHI+PGE6eGZybT48YTpvZmYgeD0iMCIgeT0iMCIvPjxhOmV4dCBjeD0iMCIgY3k9IjAiLz48YTpjaE9mZiB4PSIwIiB5PSIwIi8+PGE6Y2hFeHQgY3g9IjAiIGN5PSIwIi8+PC9hOnhmcm0+PC9wOmdycFNwUHI+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIyIiBuYW1lPSJUaXRsZSAxIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJ0aXRsZSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQcj48YTpkZWZSUHIvPjwvYTpsdmwxcFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGl0bGUgc3R5bGU8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIzIiBuYW1lPSJUZXh0IFBsYWNlaG9sZGVyIDIiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImJvZHkiIGlkeD0iMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI0NTcyMDAiIHk9IjE1MzUxMTMiLz48YTpleHQgY3g9IjQwNDAxODgiIGN5PSI2Mzk3NjIiLz48L2E6eGZybT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByIGFuY2hvcj0iYiIvPjxhOmxzdFN0eWxlPjxhOmx2bDFwUHIgbWFyTD0iMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjQwMCIgYj0iMSIvPjwvYTpsdmwxcFByPjxhOmx2bDJwUHIgbWFyTD0iNDU3MjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIyMDAwIiBiPSIxIi8+PC9hOmx2bDJwUHI+PGE6bHZsM3BQciBtYXJMPSI5MTQ0MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE4MDAiIGI9IjEiLz48L2E6bHZsM3BQcj48YTpsdmw0cFByIG1hckw9IjEzNzE2MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsNHBQcj48YTpsdmw1cFByIG1hckw9IjE4Mjg4MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsNXBQcj48YTpsdmw2cFByIG1hckw9IjIyODYwMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsNnBQcj48YTpsdmw3cFByIG1hckw9IjI3NDMyMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsN3BQcj48YTpsdmw4cFByIG1hckw9IjMyMDA0MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsOHBQcj48YTpsdmw5cFByIG1hckw9IjM2NTc2MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjE2MDAiIGI9IjEiLz48L2E6bHZsOXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpwUHIgbHZsPSIwIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0ZXh0IHN0eWxlczwvYTp0PjwvYTpyPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNCIgbmFtZT0iQ29udGVudCBQbGFjZWhvbGRlciAzIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCBzej0iaGFsZiIgaWR4PSIyIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjQ1NzIwMCIgeT0iMjE3NDg3NSIvPjxhOmV4dCBjeD0iNDA0MDE4OCIgY3k9IjM5NTEyODgiLz48L2E6eGZybT48L3A6c3BQcj48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZT48YTpsdmwxcFByPjxhOmRlZlJQciBzej0iMjQwMCIvPjwvYTpsdmwxcFByPjxhOmx2bDJwUHI+PGE6ZGVmUlByIHN6PSIyMDAwIi8+PC9hOmx2bDJwUHI+PGE6bHZsM3BQcj48YTpkZWZSUHIgc3o9IjE4MDAiLz48L2E6bHZsM3BQcj48YTpsdmw0cFByPjxhOmRlZlJQciBzej0iMTYwMCIvPjwvYTpsdmw0cFByPjxhOmx2bDVwUHI+PGE6ZGVmUlByIHN6PSIxNjAwIi8+PC9hOmx2bDVwUHI+PGE6bHZsNnBQcj48YTpkZWZSUHIgc3o9IjE2MDAiLz48L2E6bHZsNnBQcj48YTpsdmw3cFByPjxhOmRlZlJQciBzej0iMTYwMCIvPjwvYTpsdmw3cFByPjxhOmx2bDhwUHI+PGE6ZGVmUlByIHN6PSIxNjAwIi8+PC9hOmx2bDhwUHI+PGE6bHZsOXBQcj48YTpkZWZSUHIgc3o9IjE2MDAiLz48L2E6bHZsOXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpwUHIgbHZsPSIwIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0ZXh0IHN0eWxlczwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMSIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+U2Vjb25kIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIyIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5UaGlyZCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMyIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Rm91cnRoIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSI0Ii8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5GaWZ0aCBsZXZlbDwvYTp0PjwvYTpyPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjUiIG5hbWU9IlRleHQgUGxhY2Vob2xkZXIgNCIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iYm9keSIgc3o9InF1YXJ0ZXIiIGlkeD0iMyIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI0NjQ1MDI1IiB5PSIxNTM1MTEzIi8+PGE6ZXh0IGN4PSI0MDQxNzc1IiBjeT0iNjM5NzYyIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciBhbmNob3I9ImIiLz48YTpsc3RTdHlsZT48YTpsdmwxcFByIG1hckw9IjAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjI0MDAiIGI9IjEiLz48L2E6bHZsMXBQcj48YTpsdmwycFByIG1hckw9IjQ1NzIwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIgYj0iMSIvPjwvYTpsdmwycFByPjxhOmx2bDNwUHIgbWFyTD0iOTE0NDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxODAwIiBiPSIxIi8+PC9hOmx2bDNwUHI+PGE6bHZsNHBQciBtYXJMPSIxMzcxNjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDRwUHI+PGE6bHZsNXBQciBtYXJMPSIxODI4ODAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDVwUHI+PGE6bHZsNnBQciBtYXJMPSIyMjg2MDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDZwUHI+PGE6bHZsN3BQciBtYXJMPSIyNzQzMjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDdwUHI+PGE6bHZsOHBQciBtYXJMPSIzMjAwNDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDhwUHI+PGE6bHZsOXBQciBtYXJMPSIzNjU3NjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNjAwIiBiPSIxIi8+PC9hOmx2bDlwUHI+PC9hOmxzdFN0eWxlPjxhOnA+PGE6cFByIGx2bD0iMCIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGV4dCBzdHlsZXM8L2E6dD48L2E6cj48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjYiIG5hbWU9IkNvbnRlbnQgUGxhY2Vob2xkZXIgNSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggc3o9InF1YXJ0ZXIiIGlkeD0iNCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSI0NjQ1MDI1IiB5PSIyMTc0ODc1Ii8+PGE6ZXh0IGN4PSI0MDQxNzc1IiBjeT0iMzk1MTI4OCIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlPjxhOmx2bDFwUHI+PGE6ZGVmUlByIHN6PSIyNDAwIi8+PC9hOmx2bDFwUHI+PGE6bHZsMnBQcj48YTpkZWZSUHIgc3o9IjIwMDAiLz48L2E6bHZsMnBQcj48YTpsdmwzcFByPjxhOmRlZlJQciBzej0iMTgwMCIvPjwvYTpsdmwzcFByPjxhOmx2bDRwUHI+PGE6ZGVmUlByIHN6PSIxNjAwIi8+PC9hOmx2bDRwUHI+PGE6bHZsNXBQcj48YTpkZWZSUHIgc3o9IjE2MDAiLz48L2E6bHZsNXBQcj48YTpsdmw2cFByPjxhOmRlZlJQciBzej0iMTYwMCIvPjwvYTpsdmw2cFByPjxhOmx2bDdwUHI+PGE6ZGVmUlByIHN6PSIxNjAwIi8+PC9hOmx2bDdwUHI+PGE6bHZsOHBQcj48YTpkZWZSUHIgc3o9IjE2MDAiLz48L2E6bHZsOHBQcj48YTpsdmw5cFByPjxhOmRlZlJQciBzej0iMTYwMCIvPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIxIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5TZWNvbmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjIiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlRoaXJkIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIzIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5Gb3VydGggbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjQiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZpZnRoIGxldmVsPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNyIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciA2Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI4IiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgNyIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iOSIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDgiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9Ijk5MDE1ODczNiIvPjwvcDpleHQ+PC9wOmV4dExzdD48L3A6Y1NsZD48cDpjbHJNYXBPdnI+PGE6bWFzdGVyQ2xyTWFwcGluZy8+PC9wOmNsck1hcE92cj48L3A6c2xkTGF5b3V0Pg==","ppt/slideLayouts/_rels/slideLayout5.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout6.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InRpdGxlT25seSIgcHJlc2VydmU9IjEiPjxwOmNTbGQgbmFtZT0iVGl0bGUgT25seSI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iVGl0bGUgMSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0idGl0bGUiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGl0bGUgc3R5bGU8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIzIiBuYW1lPSJEYXRlIFBsYWNlaG9sZGVyIDIiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImR0IiBzej0iaGFsZiIgaWR4PSIxMCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7NUJDQUQwODUtRThBNi04ODQ1LUJENEUtQ0I0Q0NBMDU5RkM0fSIgdHlwZT0iZGF0ZXRpbWVGaWd1cmVPdXQiPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PjEvMjcvMTM8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjQiIG5hbWU9IkZvb3RlciBQbGFjZWhvbGRlciAzIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJmdHIiIHN6PSJxdWFydGVyIiBpZHg9IjExIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI1IiBuYW1lPSJTbGlkZSBOdW1iZXIgUGxhY2Vob2xkZXIgNCIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0ic2xkTnVtIiBzej0icXVhcnRlciIgaWR4PSIxMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7QzFGRjZEQTktMDA4Ri04QjQ4LTkyQTYtQjY1MjI5ODQ3OEJGfSIgdHlwZT0ic2xpZGVudW0iPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PuKAuSPigLo8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48L3A6c3BUcmVlPjxwOmV4dExzdD48cDpleHQgdXJpPSJ7QkI5NjJDOEItQjE0Ri00RDk3LUFGNjUtRjUzNDRDQjhBQzNFfSI+PHAxNDpjcmVhdGlvbklkIHhtbG5zOnAxND0iaHR0cDovL3NjaGVtYXMubWljcm9zb2Z0LmNvbS9vZmZpY2UvcG93ZXJwb2ludC8yMDEwL21haW4iIHZhbD0iNzI3MDI3NzExIi8+PC9wOmV4dD48L3A6ZXh0THN0PjwvcDpjU2xkPjxwOmNsck1hcE92cj48YTptYXN0ZXJDbHJNYXBwaW5nLz48L3A6Y2xyTWFwT3ZyPjwvcDpzbGRMYXlvdXQ+","ppt/slideLayouts/_rels/slideLayout6.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout7.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9ImJsYW5rIiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJCbGFuayI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciAxIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIzIiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgMiIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNCIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDMiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjEyMTI5OTk4MTgiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwT3ZyPjxhOm1hc3RlckNsck1hcHBpbmcvPjwvcDpjbHJNYXBPdnI+PC9wOnNsZExheW91dD4=","ppt/slideLayouts/_rels/slideLayout7.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout8.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9Im9ialR4IiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJDb250ZW50IHdpdGggQ2FwdGlvbiI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iVGl0bGUgMSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0idGl0bGUiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHI+PGE6eGZybT48YTpvZmYgeD0iNDU3MjAwIiB5PSIyNzMwNTAiLz48YTpleHQgY3g9IjMwMDgzMTMiIGN5PSIxMTYyMDUwIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQciBhbmNob3I9ImIiLz48YTpsc3RTdHlsZT48YTpsdmwxcFByIGFsZ249ImwiPjxhOmRlZlJQciBzej0iMjAwMCIgYj0iMSIvPjwvYTpsdmwxcFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGl0bGUgc3R5bGU8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSIzIiBuYW1lPSJDb250ZW50IFBsYWNlaG9sZGVyIDIiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIGlkeD0iMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIzNTc1MDUwIiB5PSIyNzMwNTAiLz48YTpleHQgY3g9IjUxMTE3NTAiIGN5PSI1ODUzMTEzIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQcj48YTpkZWZSUHIgc3o9IjMyMDAiLz48L2E6bHZsMXBQcj48YTpsdmwycFByPjxhOmRlZlJQciBzej0iMjgwMCIvPjwvYTpsdmwycFByPjxhOmx2bDNwUHI+PGE6ZGVmUlByIHN6PSIyNDAwIi8+PC9hOmx2bDNwUHI+PGE6bHZsNHBQcj48YTpkZWZSUHIgc3o9IjIwMDAiLz48L2E6bHZsNHBQcj48YTpsdmw1cFByPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw1cFByPjxhOmx2bDZwUHI+PGE6ZGVmUlByIHN6PSIyMDAwIi8+PC9hOmx2bDZwUHI+PGE6bHZsN3BQcj48YTpkZWZSUHIgc3o9IjIwMDAiLz48L2E6bHZsN3BQcj48YTpsdmw4cFByPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw4cFByPjxhOmx2bDlwUHI+PGE6ZGVmUlByIHN6PSIyMDAwIi8+PC9hOmx2bDlwUHI+PC9hOmxzdFN0eWxlPjxhOnA+PGE6cFByIGx2bD0iMCIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Q2xpY2sgdG8gZWRpdCBNYXN0ZXIgdGV4dCBzdHlsZXM8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjEiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PlNlY29uZCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMiIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+VGhpcmQgbGV2ZWw8L2E6dD48L2E6cj48L2E6cD48YTpwPjxhOnBQciBsdmw9IjMiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkZvdXJ0aCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iNCIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+RmlmdGggbGV2ZWw8L2E6dD48L2E6cj48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI0IiBuYW1lPSJUZXh0IFBsYWNlaG9sZGVyIDMiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImJvZHkiIHN6PSJoYWxmIiBpZHg9IjIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHI+PGE6eGZybT48YTpvZmYgeD0iNDU3MjAwIiB5PSIxNDM1MTAwIi8+PGE6ZXh0IGN4PSIzMDA4MzEzIiBjeT0iNDY5MTA2MyIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlPjxhOmx2bDFwUHIgbWFyTD0iMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMTQwMCIvPjwvYTpsdmwxcFByPjxhOmx2bDJwUHIgbWFyTD0iNDU3MjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxMjAwIi8+PC9hOmx2bDJwUHI+PGE6bHZsM3BQciBtYXJMPSI5MTQ0MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjEwMDAiLz48L2E6bHZsM3BQcj48YTpsdmw0cFByIG1hckw9IjEzNzE2MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjkwMCIvPjwvYTpsdmw0cFByPjxhOmx2bDVwUHIgbWFyTD0iMTgyODgwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iOTAwIi8+PC9hOmx2bDVwUHI+PGE6bHZsNnBQciBtYXJMPSIyMjg2MDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSI5MDAiLz48L2E6bHZsNnBQcj48YTpsdmw3cFByIG1hckw9IjI3NDMyMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjkwMCIvPjwvYTpsdmw3cFByPjxhOmx2bDhwUHIgbWFyTD0iMzIwMDQwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iOTAwIi8+PC9hOmx2bDhwUHI+PGE6bHZsOXBQciBtYXJMPSIzNjU3NjAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSI5MDAiLz48L2E6bHZsOXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpwUHIgbHZsPSIwIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0ZXh0IHN0eWxlczwvYTp0PjwvYTpyPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNSIgbmFtZT0iRGF0ZSBQbGFjZWhvbGRlciA0Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJkdCIgc3o9ImhhbGYiIGlkeD0iMTAiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0iezVCQ0FEMDg1LUU4QTYtODg0NS1CRDRFLUNCNENDQTA1OUZDNH0iIHR5cGU9ImRhdGV0aW1lRmlndXJlT3V0Ij48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD4xLzI3LzEzPC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI2IiBuYW1lPSJGb290ZXIgUGxhY2Vob2xkZXIgNSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZnRyIiBzej0icXVhcnRlciIgaWR4PSIxMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNyIgbmFtZT0iU2xpZGUgTnVtYmVyIFBsYWNlaG9sZGVyIDYiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InNsZE51bSIgc3o9InF1YXJ0ZXIiIGlkeD0iMTIiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmZsZCBpZD0ie0MxRkY2REE5LTAwOEYtOEI0OC05MkE2LUI2NTIyOTg0NzhCRn0iIHR5cGU9InNsaWRlbnVtIj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD7igLkj4oC6PC9hOnQ+PC9hOmZsZD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PC9wOnNwVHJlZT48cDpleHRMc3Q+PHA6ZXh0IHVyaT0ie0JCOTYyQzhCLUIxNEYtNEQ5Ny1BRjY1LUY1MzQ0Q0I4QUMzRX0iPjxwMTQ6Y3JlYXRpb25JZCB4bWxuczpwMTQ9Imh0dHA6Ly9zY2hlbWFzLm1pY3Jvc29mdC5jb20vb2ZmaWNlL3Bvd2VycG9pbnQvMjAxMC9tYWluIiB2YWw9IjE4NDA3MjY1NjAiLz48L3A6ZXh0PjwvcDpleHRMc3Q+PC9wOmNTbGQ+PHA6Y2xyTWFwT3ZyPjxhOm1hc3RlckNsck1hcHBpbmcvPjwvcDpjbHJNYXBPdnI+PC9wOnNsZExheW91dD4=","ppt/slideLayouts/_rels/slideLayout8.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout9.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InBpY1R4IiBwcmVzZXJ2ZT0iMSI+PHA6Y1NsZCBuYW1lPSJQaWN0dXJlIHdpdGggQ2FwdGlvbiI+PHA6c3BUcmVlPjxwOm52R3JwU3BQcj48cDpjTnZQciBpZD0iMSIgbmFtZT0iIi8+PHA6Y052R3JwU3BQci8+PHA6bnZQci8+PC9wOm52R3JwU3BQcj48cDpncnBTcFByPjxhOnhmcm0+PGE6b2ZmIHg9IjAiIHk9IjAiLz48YTpleHQgY3g9IjAiIGN5PSIwIi8+PGE6Y2hPZmYgeD0iMCIgeT0iMCIvPjxhOmNoRXh0IGN4PSIwIiBjeT0iMCIvPjwvYTp4ZnJtPjwvcDpncnBTcFByPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMiIgbmFtZT0iVGl0bGUgMSIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0idGl0bGUiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHI+PGE6eGZybT48YTpvZmYgeD0iMTc5MjI4OCIgeT0iNDgwMDYwMCIvPjxhOmV4dCBjeD0iNTQ4NjQwMCIgY3k9IjU2NjczOCIvPjwvYTp4ZnJtPjwvcDpzcFByPjxwOnR4Qm9keT48YTpib2R5UHIgYW5jaG9yPSJiIi8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBhbGduPSJsIj48YTpkZWZSUHIgc3o9IjIwMDAiIGI9IjEiLz48L2E6bHZsMXBQcj48L2E6bHN0U3R5bGU+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iUGljdHVyZSBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJwaWMiIGlkeD0iMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIxNzkyMjg4IiB5PSI2MTI3NzUiLz48YTpleHQgY3g9IjU0ODY0MDAiIGN5PSI0MTE0ODAwIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBtYXJMPSIwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIzMjAwIi8+PC9hOmx2bDFwUHI+PGE6bHZsMnBQciBtYXJMPSI0NTcyMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjI4MDAiLz48L2E6bHZsMnBQcj48YTpsdmwzcFByIG1hckw9IjkxNDQwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjQwMCIvPjwvYTpsdmwzcFByPjxhOmx2bDRwUHIgbWFyTD0iMTM3MTYwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw0cFByPjxhOmx2bDVwUHIgbWFyTD0iMTgyODgwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw1cFByPjxhOmx2bDZwUHIgbWFyTD0iMjI4NjAwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw2cFByPjxhOmx2bDdwUHIgbWFyTD0iMjc0MzIwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw3cFByPjxhOmx2bDhwUHIgbWFyTD0iMzIwMDQwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw4cFByPjxhOmx2bDlwUHIgbWFyTD0iMzY1NzYwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMjAwMCIvPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjQiIG5hbWU9IlRleHQgUGxhY2Vob2xkZXIgMyIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iYm9keSIgc3o9ImhhbGYiIGlkeD0iMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIxNzkyMjg4IiB5PSI1MzY3MzM4Ii8+PGE6ZXh0IGN4PSI1NDg2NDAwIiBjeT0iODA0ODYyIi8+PC9hOnhmcm0+PC9wOnNwUHI+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGU+PGE6bHZsMXBQciBtYXJMPSIwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSIxNDAwIi8+PC9hOmx2bDFwUHI+PGE6bHZsMnBQciBtYXJMPSI0NTcyMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjEyMDAiLz48L2E6bHZsMnBQcj48YTpsdmwzcFByIG1hckw9IjkxNDQwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iMTAwMCIvPjwvYTpsdmwzcFByPjxhOmx2bDRwUHIgbWFyTD0iMTM3MTYwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iOTAwIi8+PC9hOmx2bDRwUHI+PGE6bHZsNXBQciBtYXJMPSIxODI4ODAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSI5MDAiLz48L2E6bHZsNXBQcj48YTpsdmw2cFByIG1hckw9IjIyODYwMDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjkwMCIvPjwvYTpsdmw2cFByPjxhOmx2bDdwUHIgbWFyTD0iMjc0MzIwMCIgaW5kZW50PSIwIj48YTpidU5vbmUvPjxhOmRlZlJQciBzej0iOTAwIi8+PC9hOmx2bDdwUHI+PGE6bHZsOHBQciBtYXJMPSIzMjAwNDAwIiBpbmRlbnQ9IjAiPjxhOmJ1Tm9uZS8+PGE6ZGVmUlByIHN6PSI5MDAiLz48L2E6bHZsOHBQcj48YTpsdmw5cFByIG1hckw9IjM2NTc2MDAiIGluZGVudD0iMCI+PGE6YnVOb25lLz48YTpkZWZSUHIgc3o9IjkwMCIvPjwvYTpsdmw5cFByPjwvYTpsc3RTdHlsZT48YTpwPjxhOnBQciBsdmw9IjAiLz48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRleHQgc3R5bGVzPC9hOnQ+PC9hOnI+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI1IiBuYW1lPSJEYXRlIFBsYWNlaG9sZGVyIDQiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImR0IiBzej0iaGFsZiIgaWR4PSIxMCIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7NUJDQUQwODUtRThBNi04ODQ1LUJENEUtQ0I0Q0NBMDU5RkM0fSIgdHlwZT0iZGF0ZXRpbWVGaWd1cmVPdXQiPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PjEvMjcvMTM8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjYiIG5hbWU9IkZvb3RlciBQbGFjZWhvbGRlciA1Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJmdHIiIHN6PSJxdWFydGVyIiBpZHg9IjExIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTplbmRQYXJhUlByIGxhbmc9ImVuLVVTIi8+PC9hOnA+PC9wOnR4Qm9keT48L3A6c3A+PHA6c3A+PHA6bnZTcFByPjxwOmNOdlByIGlkPSI3IiBuYW1lPSJTbGlkZSBOdW1iZXIgUGxhY2Vob2xkZXIgNiIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0ic2xkTnVtIiBzej0icXVhcnRlciIgaWR4PSIxMiIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQci8+PGE6bHN0U3R5bGUvPjxhOnA+PGE6ZmxkIGlkPSJ7QzFGRjZEQTktMDA4Ri04QjQ4LTkyQTYtQjY1MjI5ODQ3OEJGfSIgdHlwZT0ic2xpZGVudW0iPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PuKAuSPigLo8L2E6dD48L2E6ZmxkPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48L3A6c3BUcmVlPjxwOmV4dExzdD48cDpleHQgdXJpPSJ7QkI5NjJDOEItQjE0Ri00RDk3LUFGNjUtRjUzNDRDQjhBQzNFfSI+PHAxNDpjcmVhdGlvbklkIHhtbG5zOnAxND0iaHR0cDovL3NjaGVtYXMubWljcm9zb2Z0LmNvbS9vZmZpY2UvcG93ZXJwb2ludC8yMDEwL21haW4iIHZhbD0iMzg4OTIzNjkzOSIvPjwvcDpleHQ+PC9wOmV4dExzdD48L3A6Y1NsZD48cDpjbHJNYXBPdnI+PGE6bWFzdGVyQ2xyTWFwcGluZy8+PC9wOmNsck1hcE92cj48L3A6c2xkTGF5b3V0Pg==","ppt/slideLayouts/_rels/slideLayout9.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/slideLayouts/slideLayout10.xml":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8cDpzbGRMYXlvdXQgeG1sbnM6YT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL2RyYXdpbmdtbC8yMDA2L21haW4iIHhtbG5zOnI9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMiIHhtbG5zOnA9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wcmVzZW50YXRpb25tbC8yMDA2L21haW4iIHR5cGU9InZlcnRUeCIgcHJlc2VydmU9IjEiPjxwOmNTbGQgbmFtZT0iVGl0bGUgYW5kIFZlcnRpY2FsIFRleHQiPjxwOnNwVHJlZT48cDpudkdycFNwUHI+PHA6Y052UHIgaWQ9IjEiIG5hbWU9IiIvPjxwOmNOdkdycFNwUHIvPjxwOm52UHIvPjwvcDpudkdycFNwUHI+PHA6Z3JwU3BQcj48YTp4ZnJtPjxhOm9mZiB4PSIwIiB5PSIwIi8+PGE6ZXh0IGN4PSIwIiBjeT0iMCIvPjxhOmNoT2ZmIHg9IjAiIHk9IjAiLz48YTpjaEV4dCBjeD0iMCIgY3k9IjAiLz48L2E6eGZybT48L3A6Z3JwU3BQcj48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjIiIG5hbWU9IlRpdGxlIDEiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9InRpdGxlIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTpyPjxhOnJQciBsYW5nPSJlbi1VUyIgc210Q2xlYW49IjAiLz48YTp0PkNsaWNrIHRvIGVkaXQgTWFzdGVyIHRpdGxlIHN0eWxlPC9hOnQ+PC9hOnI+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iMyIgbmFtZT0iVmVydGljYWwgVGV4dCBQbGFjZWhvbGRlciAyIi8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJib2R5IiBvcmllbnQ9InZlcnQiIGlkeD0iMSIvPjwvcDpudlByPjwvcDpudlNwUHI+PHA6c3BQci8+PHA6dHhCb2R5PjxhOmJvZHlQciB2ZXJ0PSJlYVZlcnQiLz48YTpsc3RTdHlsZS8+PGE6cD48YTpwUHIgbHZsPSIwIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5DbGljayB0byBlZGl0IE1hc3RlciB0ZXh0IHN0eWxlczwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMSIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+U2Vjb25kIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSIyIi8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5UaGlyZCBsZXZlbDwvYTp0PjwvYTpyPjwvYTpwPjxhOnA+PGE6cFByIGx2bD0iMyIvPjxhOnI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+Rm91cnRoIGxldmVsPC9hOnQ+PC9hOnI+PC9hOnA+PGE6cD48YTpwUHIgbHZsPSI0Ii8+PGE6cj48YTpyUHIgbGFuZz0iZW4tVVMiIHNtdENsZWFuPSIwIi8+PGE6dD5GaWZ0aCBsZXZlbDwvYTp0PjwvYTpyPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjQiIG5hbWU9IkRhdGUgUGxhY2Vob2xkZXIgMyIvPjxwOmNOdlNwUHI+PGE6c3BMb2NrcyBub0dycD0iMSIvPjwvcDpjTnZTcFByPjxwOm52UHI+PHA6cGggdHlwZT0iZHQiIHN6PSJoYWxmIiBpZHg9IjEwIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTpmbGQgaWQ9Ins1QkNBRDA4NS1FOEE2LTg4NDUtQkQ0RS1DQjRDQ0EwNTlGQzR9IiB0eXBlPSJkYXRldGltZUZpZ3VyZU91dCI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+MS8yNy8xMzwvYTp0PjwvYTpmbGQ+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjxwOnNwPjxwOm52U3BQcj48cDpjTnZQciBpZD0iNSIgbmFtZT0iRm9vdGVyIFBsYWNlaG9sZGVyIDQiLz48cDpjTnZTcFByPjxhOnNwTG9ja3Mgbm9HcnA9IjEiLz48L3A6Y052U3BQcj48cDpudlByPjxwOnBoIHR5cGU9ImZ0ciIgc3o9InF1YXJ0ZXIiIGlkeD0iMTEiLz48L3A6bnZQcj48L3A6bnZTcFByPjxwOnNwUHIvPjxwOnR4Qm9keT48YTpib2R5UHIvPjxhOmxzdFN0eWxlLz48YTpwPjxhOmVuZFBhcmFSUHIgbGFuZz0iZW4tVVMiLz48L2E6cD48L3A6dHhCb2R5PjwvcDpzcD48cDpzcD48cDpudlNwUHI+PHA6Y052UHIgaWQ9IjYiIG5hbWU9IlNsaWRlIE51bWJlciBQbGFjZWhvbGRlciA1Ii8+PHA6Y052U3BQcj48YTpzcExvY2tzIG5vR3JwPSIxIi8+PC9wOmNOdlNwUHI+PHA6bnZQcj48cDpwaCB0eXBlPSJzbGROdW0iIHN6PSJxdWFydGVyIiBpZHg9IjEyIi8+PC9wOm52UHI+PC9wOm52U3BQcj48cDpzcFByLz48cDp0eEJvZHk+PGE6Ym9keVByLz48YTpsc3RTdHlsZS8+PGE6cD48YTpmbGQgaWQ9IntDMUZGNkRBOS0wMDhGLThCNDgtOTJBNi1CNjUyMjk4NDc4QkZ9IiB0eXBlPSJzbGlkZW51bSI+PGE6clByIGxhbmc9ImVuLVVTIiBzbXRDbGVhbj0iMCIvPjxhOnQ+4oC5I+KAujwvYTp0PjwvYTpmbGQ+PGE6ZW5kUGFyYVJQciBsYW5nPSJlbi1VUyIvPjwvYTpwPjwvcDp0eEJvZHk+PC9wOnNwPjwvcDpzcFRyZWU+PHA6ZXh0THN0PjxwOmV4dCB1cmk9IntCQjk2MkM4Qi1CMTRGLTREOTctQUY2NS1GNTM0NENCOEFDM0V9Ij48cDE0OmNyZWF0aW9uSWQgeG1sbnM6cDE0PSJodHRwOi8vc2NoZW1hcy5taWNyb3NvZnQuY29tL29mZmljZS9wb3dlcnBvaW50LzIwMTAvbWFpbiIgdmFsPSIyOTEwOTI3OTY0Ii8+PC9wOmV4dD48L3A6ZXh0THN0PjwvcDpjU2xkPjxwOmNsck1hcE92cj48YTptYXN0ZXJDbHJNYXBwaW5nLz48L3A6Y2xyTWFwT3ZyPjwvcDpzbGRMYXlvdXQ+","ppt/slideLayouts/_rels/slideLayout10.xml.rels":"PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcyc/Pgo8UmVsYXRpb25zaGlwcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9yZWxhdGlvbnNoaXBzIj48UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3NsaWRlTWFzdGVyIiBUYXJnZXQ9Ii4uL3NsaWRlTWFzdGVycy9zbGlkZU1hc3RlcjEueG1sIi8+PC9SZWxhdGlvbnNoaXBzPg==","ppt/printerSettings/printerSettings1.bin":"AgAAAAEAAACqGQAAPD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4KPCFET0NUWVBFIHBsaXN0IFBVQkxJQyAiLS8vQXBwbGUvL0RURCBQTElTVCAxLjAvL0VOIiAiaHR0cDovL3d3dy5hcHBsZS5jb20vRFREcy9Qcm9wZXJ0eUxpc3QtMS4wLmR0ZCI+CjxwbGlzdCB2ZXJzaW9uPSIxLjAiPgo8ZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1Ib3Jpem9udGFsUmVzPC9rZXk+Cgk8ZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuY3JlYXRvcjwva2V5PgoJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5pdGVtQXJyYXk8L2tleT4KCQk8YXJyYXk+CgkJCTxkaWN0PgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQuUGFnZUZvcm1hdC5QTUhvcml6b250YWxSZXM8L2tleT4KCQkJCTxyZWFsPjcyPC9yZWFsPgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJPC9kaWN0PgoJCTwvYXJyYXk+Cgk8L2RpY3Q+Cgk8a2V5PmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0LlBNT3JpZW50YXRpb248L2tleT4KCTxkaWN0PgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJPHN0cmluZz5jb20uYXBwbGUuam9idGlja2V0PC9zdHJpbmc+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCTxhcnJheT4KCQkJPGRpY3Q+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0LlBNT3JpZW50YXRpb248L2tleT4KCQkJCTxpbnRlZ2VyPjE8L2ludGVnZXI+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQk8L2RpY3Q+CgkJPC9hcnJheT4KCTwvZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1TY2FsaW5nPC9rZXk+Cgk8ZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuY3JlYXRvcjwva2V5PgoJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5pdGVtQXJyYXk8L2tleT4KCQk8YXJyYXk+CgkJCTxkaWN0PgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQuUGFnZUZvcm1hdC5QTVNjYWxpbmc8L2tleT4KCQkJCTxyZWFsPjE8L3JlYWw+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQk8L2RpY3Q+CgkJPC9hcnJheT4KCTwvZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1WZXJ0aWNhbFJlczwva2V5PgoJPGRpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJPGFycmF5PgoJCQk8ZGljdD4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1WZXJ0aWNhbFJlczwva2V5PgoJCQkJPHJlYWw+NzI8L3JlYWw+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQk8L2RpY3Q+CgkJPC9hcnJheT4KCTwvZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1WZXJ0aWNhbFNjYWxpbmc8L2tleT4KCTxkaWN0PgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJPHN0cmluZz5jb20uYXBwbGUuam9idGlja2V0PC9zdHJpbmc+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCTxhcnJheT4KCQkJPGRpY3Q+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0LlBNVmVydGljYWxTY2FsaW5nPC9rZXk+CgkJCQk8cmVhbD4xPC9yZWFsPgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJPC9kaWN0PgoJCTwvYXJyYXk+Cgk8L2RpY3Q+Cgk8a2V5PmNvbS5hcHBsZS5wcmludC5zdWJUaWNrZXQucGFwZXJfaW5mb190aWNrZXQ8L2tleT4KCTxkaWN0PgoJCTxrZXk+UE1QUERQYXBlckNvZGVOYW1lPC9rZXk+CgkJPGRpY3Q+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJCTxhcnJheT4KCQkJCTxkaWN0PgoJCQkJCTxrZXk+UE1QUERQYXBlckNvZGVOYW1lPC9rZXk+CgkJCQkJPHN0cmluZz5MZXR0ZXI8L3N0cmluZz4KCQkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJCTwvZGljdD4KCQkJPC9hcnJheT4KCQk8L2RpY3Q+CgkJPGtleT5QTVBQRFRyYW5zbGF0aW9uU3RyaW5nUGFwZXJOYW1lPC9rZXk+CgkJPGRpY3Q+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJCTxhcnJheT4KCQkJCTxkaWN0PgoJCQkJCTxrZXk+UE1QUERUcmFuc2xhdGlvblN0cmluZ1BhcGVyTmFtZTwva2V5PgoJCQkJCTxzdHJpbmc+VVMgTGV0dGVyPC9zdHJpbmc+CgkJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJCTxpbnRlZ2VyPjA8L2ludGVnZXI+CgkJCQk8L2RpY3Q+CgkJCTwvYXJyYXk+CgkJPC9kaWN0PgoJCTxrZXk+UE1UaW9nYVBhcGVyTmFtZTwva2V5PgoJCTxkaWN0PgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuY3JlYXRvcjwva2V5PgoJCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCQk8YXJyYXk+CgkJCQk8ZGljdD4KCQkJCQk8a2V5PlBNVGlvZ2FQYXBlck5hbWU8L2tleT4KCQkJCQk8c3RyaW5nPm5hLWxldHRlcjwvc3RyaW5nPgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJPC9kaWN0PgoJCQk8L2FycmF5PgoJCTwvZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0LlBNQWRqdXN0ZWRQYWdlUmVjdDwva2V5PgoJCTxkaWN0PgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuY3JlYXRvcjwva2V5PgoJCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCQk8YXJyYXk+CgkJCQk8ZGljdD4KCQkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0LlBNQWRqdXN0ZWRQYWdlUmVjdDwva2V5PgoJCQkJCTxhcnJheT4KCQkJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJCQkJPHJlYWw+NzM0PC9yZWFsPgoJCQkJCQk8cmVhbD41NzY8L3JlYWw+CgkJCQkJPC9hcnJheT4KCQkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJCTwvZGljdD4KCQkJPC9hcnJheT4KCQk8L2RpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQuUGFnZUZvcm1hdC5QTUFkanVzdGVkUGFwZXJSZWN0PC9rZXk+CgkJPGRpY3Q+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJCTxhcnJheT4KCQkJCTxkaWN0PgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhZ2VGb3JtYXQuUE1BZGp1c3RlZFBhcGVyUmVjdDwva2V5PgoJCQkJCTxhcnJheT4KCQkJCQkJPHJlYWw+LTE4PC9yZWFsPgoJCQkJCQk8cmVhbD4tMTg8L3JlYWw+CgkJCQkJCTxyZWFsPjc3NDwvcmVhbD4KCQkJCQkJPHJlYWw+NTk0PC9yZWFsPgoJCQkJCTwvYXJyYXk+CgkJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJCTxpbnRlZ2VyPjA8L2ludGVnZXI+CgkJCQk8L2RpY3Q+CgkJCTwvYXJyYXk+CgkJPC9kaWN0PgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhcGVySW5mby5QTVBhcGVyTmFtZTwva2V5PgoJCTxkaWN0PgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuY3JlYXRvcjwva2V5PgoJCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCQk8YXJyYXk+CgkJCQk8ZGljdD4KCQkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYXBlckluZm8uUE1QYXBlck5hbWU8L2tleT4KCQkJCQk8c3RyaW5nPm5hLWxldHRlcjwvc3RyaW5nPgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJPC9kaWN0PgoJCQk8L2FycmF5PgoJCTwvZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYXBlckluZm8uUE1VbmFkanVzdGVkUGFnZVJlY3Q8L2tleT4KCQk8ZGljdD4KCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQkJPHN0cmluZz5jb20uYXBwbGUuam9idGlja2V0PC9zdHJpbmc+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5pdGVtQXJyYXk8L2tleT4KCQkJPGFycmF5PgoJCQkJPGRpY3Q+CgkJCQkJPGtleT5jb20uYXBwbGUucHJpbnQuUGFwZXJJbmZvLlBNVW5hZGp1c3RlZFBhZ2VSZWN0PC9rZXk+CgkJCQkJPGFycmF5PgoJCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJCQk8cmVhbD43MzQ8L3JlYWw+CgkJCQkJCTxyZWFsPjU3NjwvcmVhbD4KCQkJCQk8L2FycmF5PgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJPC9kaWN0PgoJCQk8L2FycmF5PgoJCTwvZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYXBlckluZm8uUE1VbmFkanVzdGVkUGFwZXJSZWN0PC9rZXk+CgkJPGRpY3Q+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJCTxhcnJheT4KCQkJCTxkaWN0PgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhcGVySW5mby5QTVVuYWRqdXN0ZWRQYXBlclJlY3Q8L2tleT4KCQkJCQk8YXJyYXk+CgkJCQkJCTxyZWFsPi0xODwvcmVhbD4KCQkJCQkJPHJlYWw+LTE4PC9yZWFsPgoJCQkJCQk8cmVhbD43NzQ8L3JlYWw+CgkJCQkJCTxyZWFsPjU5NDwvcmVhbD4KCQkJCQk8L2FycmF5PgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJPC9kaWN0PgoJCQk8L2FycmF5PgoJCTwvZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QYXBlckluZm8ucHBkLlBNUGFwZXJOYW1lPC9rZXk+CgkJPGRpY3Q+CgkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJCTxzdHJpbmc+Y29tLmFwcGxlLmpvYnRpY2tldDwvc3RyaW5nPgoJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJCTxhcnJheT4KCQkJCTxkaWN0PgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlBhcGVySW5mby5wcGQuUE1QYXBlck5hbWU8L2tleT4KCQkJCQk8c3RyaW5nPkxldHRlcjwvc3RyaW5nPgoJCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQkJPC9kaWN0PgoJCQk8L2FycmF5PgoJCTwvZGljdD4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuQVBJVmVyc2lvbjwva2V5PgoJCTxzdHJpbmc+MDAuMjA8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQudHlwZTwva2V5PgoJCTxzdHJpbmc+Y29tLmFwcGxlLnByaW50LlBhcGVySW5mb1RpY2tldDwvc3RyaW5nPgoJPC9kaWN0PgoJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LkFQSVZlcnNpb248L2tleT4KCTxzdHJpbmc+MDAuMjA8L3N0cmluZz4KCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC50eXBlPC9rZXk+Cgk8c3RyaW5nPmNvbS5hcHBsZS5wcmludC5QYWdlRm9ybWF0VGlja2V0PC9zdHJpbmc+CjwvZGljdD4KPC9wbGlzdD4KAgAAAPUKAAA8P3htbCB2ZXJzaW9uPSIxLjAiIGVuY29kaW5nPSJVVEYtOCI/Pgo8IURPQ1RZUEUgcGxpc3QgUFVCTElDICItLy9BcHBsZS8vRFREIFBMSVNUIDEuMC8vRU4iICJodHRwOi8vd3d3LmFwcGxlLmNvbS9EVERzL1Byb3BlcnR5TGlzdC0xLjAuZHRkIj4KPHBsaXN0IHZlcnNpb249IjEuMCI+CjxkaWN0PgoJPGtleT5jb20uYXBwbGUucHJpbnQuRG9jdW1lbnRUaWNrZXQuUE1TcG9vbEZvcm1hdDwva2V5PgoJPGRpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJPGFycmF5PgoJCQk8ZGljdD4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LkRvY3VtZW50VGlja2V0LlBNU3Bvb2xGb3JtYXQ8L2tleT4KCQkJCTxzdHJpbmc+YXBwbGljYXRpb24vcGRmPC9zdHJpbmc+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQk8L2RpY3Q+CgkJPC9hcnJheT4KCTwvZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3MuUE1Db3BpZXM8L2tleT4KCTxkaWN0PgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJPHN0cmluZz5jb20uYXBwbGUuam9idGlja2V0PC9zdHJpbmc+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCTxhcnJheT4KCQkJPGRpY3Q+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QcmludFNldHRpbmdzLlBNQ29waWVzPC9rZXk+CgkJCQk8aW50ZWdlcj4xPC9pbnRlZ2VyPgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJPC9kaWN0PgoJCTwvYXJyYXk+Cgk8L2RpY3Q+Cgk8a2V5PmNvbS5hcHBsZS5wcmludC5QcmludFNldHRpbmdzLlBNQ29weUNvbGxhdGU8L2tleT4KCTxkaWN0PgoJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5jcmVhdG9yPC9rZXk+CgkJPHN0cmluZz5jb20uYXBwbGUuam9idGlja2V0PC9zdHJpbmc+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0Lml0ZW1BcnJheTwva2V5PgoJCTxhcnJheT4KCQkJPGRpY3Q+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC5QcmludFNldHRpbmdzLlBNQ29weUNvbGxhdGU8L2tleT4KCQkJCTx0cnVlLz4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCTxpbnRlZ2VyPjA8L2ludGVnZXI+CgkJCTwvZGljdD4KCQk8L2FycmF5PgoJPC9kaWN0PgoJPGtleT5jb20uYXBwbGUucHJpbnQuUHJpbnRTZXR0aW5ncy5QTUZpcnN0UGFnZTwva2V5PgoJPGRpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJPGFycmF5PgoJCQk8ZGljdD4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3MuUE1GaXJzdFBhZ2U8L2tleT4KCQkJCTxpbnRlZ2VyPjE8L2ludGVnZXI+CgkJCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuc3RhdGVGbGFnPC9rZXk+CgkJCQk8aW50ZWdlcj4wPC9pbnRlZ2VyPgoJCQk8L2RpY3Q+CgkJPC9hcnJheT4KCTwvZGljdD4KCTxrZXk+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3MuUE1MYXN0UGFnZTwva2V5PgoJPGRpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJPGFycmF5PgoJCQk8ZGljdD4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3MuUE1MYXN0UGFnZTwva2V5PgoJCQkJPGludGVnZXI+MjE0NzQ4MzY0NzwvaW50ZWdlcj4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LnRpY2tldC5zdGF0ZUZsYWc8L2tleT4KCQkJCTxpbnRlZ2VyPjA8L2ludGVnZXI+CgkJCTwvZGljdD4KCQk8L2FycmF5PgoJPC9kaWN0PgoJPGtleT5jb20uYXBwbGUucHJpbnQuUHJpbnRTZXR0aW5ncy5QTVBhZ2VSYW5nZTwva2V5PgoJPGRpY3Q+CgkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LmNyZWF0b3I8L2tleT4KCQk8c3RyaW5nPmNvbS5hcHBsZS5qb2J0aWNrZXQ8L3N0cmluZz4KCQk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuaXRlbUFycmF5PC9rZXk+CgkJPGFycmF5PgoJCQk8ZGljdD4KCQkJCTxrZXk+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3MuUE1QYWdlUmFuZ2U8L2tleT4KCQkJCTxhcnJheT4KCQkJCQk8aW50ZWdlcj4xPC9pbnRlZ2VyPgoJCQkJCTxpbnRlZ2VyPjIxNDc0ODM2NDc8L2ludGVnZXI+CgkJCQk8L2FycmF5PgoJCQkJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnN0YXRlRmxhZzwva2V5PgoJCQkJPGludGVnZXI+MDwvaW50ZWdlcj4KCQkJPC9kaWN0PgoJCTwvYXJyYXk+Cgk8L2RpY3Q+Cgk8a2V5PmNvbS5hcHBsZS5wcmludC50aWNrZXQuQVBJVmVyc2lvbjwva2V5PgoJPHN0cmluZz4wMC4yMDwvc3RyaW5nPgoJPGtleT5jb20uYXBwbGUucHJpbnQudGlja2V0LnR5cGU8L2tleT4KCTxzdHJpbmc+Y29tLmFwcGxlLnByaW50LlByaW50U2V0dGluZ3NUaWNrZXQ8L3N0cmluZz4KPC9kaWN0Pgo8L3BsaXN0Pgo=","docProps/thumbnail.jpeg":"/9j/4AAQSkZJRgABAQEASABIAAD/4ge4SUNDX1BST0ZJTEUAAQEAAAeoYXBwbAIgAABtbnRyUkdCIFhZWiAH2QACABkACwAaAAthY3NwQVBQTAAAAABhcHBsAAAAAAAAAAAAAAAAAAAAAAAA9tYAAQAAAADTLWFwcGwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAtkZXNjAAABCAAAAG9kc2NtAAABeAAABWxjcHJ0AAAG5AAAADh3dHB0AAAHHAAAABRyWFlaAAAHMAAAABRnWFlaAAAHRAAAABRiWFlaAAAHWAAAABRyVFJDAAAHbAAAAA5jaGFkAAAHfAAAACxiVFJDAAAHbAAAAA5nVFJDAAAHbAAAAA5kZXNjAAAAAAAAABRHZW5lcmljIFJHQiBQcm9maWxlAAAAAAAAAAAAAAAUR2VuZXJpYyBSR0IgUHJvZmlsZQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAbWx1YwAAAAAAAAAeAAAADHNrU0sAAAAoAAABeGhySFIAAAAoAAABoGNhRVMAAAAkAAAByHB0QlIAAAAmAAAB7HVrVUEAAAAqAAACEmZyRlUAAAAoAAACPHpoVFcAAAAWAAACZGl0SVQAAAAoAAACem5iTk8AAAAmAAAComtvS1IAAAAWAAACyGNzQ1oAAAAiAAAC3mhlSUwAAAAeAAADAGRlREUAAAAsAAADHmh1SFUAAAAoAAADSnN2U0UAAAAmAAAConpoQ04AAAAWAAADcmphSlAAAAAaAAADiHJvUk8AAAAkAAADomVsR1IAAAAiAAADxnB0UE8AAAAmAAAD6G5sTkwAAAAoAAAEDmVzRVMAAAAmAAAD6HRoVEgAAAAkAAAENnRyVFIAAAAiAAAEWmZpRkkAAAAoAAAEfHBsUEwAAAAsAAAEpHJ1UlUAAAAiAAAE0GFyRUcAAAAmAAAE8mVuVVMAAAAmAAAFGGRhREsAAAAuAAAFPgBWAWEAZQBvAGIAZQBjAG4A/QAgAFIARwBCACAAcAByAG8AZgBpAGwARwBlAG4AZQByAGkBDQBrAGkAIABSAEcAQgAgAHAAcgBvAGYAaQBsAFAAZQByAGYAaQBsACAAUgBHAEIAIABnAGUAbgDoAHIAaQBjAFAAZQByAGYAaQBsACAAUgBHAEIAIABHAGUAbgDpAHIAaQBjAG8EFwQwBDMEMAQ7BEwEPQQ4BDkAIAQ/BEAEPgREBDAEOQQ7ACAAUgBHAEIAUAByAG8AZgBpAGwAIABnAOkAbgDpAHIAaQBxAHUAZQAgAFIAVgBCkBp1KAAgAFIARwBCACCCcl9pY8+P8ABQAHIAbwBmAGkAbABvACAAUgBHAEIAIABnAGUAbgBlAHIAaQBjAG8ARwBlAG4AZQByAGkAcwBrACAAUgBHAEIALQBwAHIAbwBmAGkAbMd8vBgAIABSAEcAQgAg1QS4XNMMx3wATwBiAGUAYwBuAP0AIABSAEcAQgAgAHAAcgBvAGYAaQBsBeQF6AXVBeQF2QXcACAAUgBHAEIAIAXbBdwF3AXZAEEAbABsAGcAZQBtAGUAaQBuAGUAcwAgAFIARwBCAC0AUAByAG8AZgBpAGwAwQBsAHQAYQBsAOEAbgBvAHMAIABSAEcAQgAgAHAAcgBvAGYAaQBsZm6QGgAgAFIARwBCACBjz4/wZYdO9k4AgiwAIABSAEcAQgAgMNcw7TDVMKEwpDDrAFAAcgBvAGYAaQBsACAAUgBHAEIAIABnAGUAbgBlAHIAaQBjA5MDtQO9A7kDugPMACADwAPBA78DxgOvA7sAIABSAEcAQgBQAGUAcgBmAGkAbAAgAFIARwBCACAAZwBlAG4A6QByAGkAYwBvAEEAbABnAGUAbQBlAGUAbgAgAFIARwBCAC0AcAByAG8AZgBpAGUAbA5CDhsOIw5EDh8OJQ5MACAAUgBHAEIAIA4XDjEOSA4nDkQOGwBHAGUAbgBlAGwAIABSAEcAQgAgAFAAcgBvAGYAaQBsAGkAWQBsAGUAaQBuAGUAbgAgAFIARwBCAC0AcAByAG8AZgBpAGkAbABpAFUAbgBpAHcAZQByAHMAYQBsAG4AeQAgAHAAcgBvAGYAaQBsACAAUgBHAEIEHgQxBEkEOAQ5ACAEPwRABD4ERAQ4BDsETAAgAFIARwBCBkUGRAZBACAGKgY5BjEGSgZBACAAUgBHAEIAIAYnBkQGOQYnBkUARwBlAG4AZQByAGkAYwAgAFIARwBCACAAUAByAG8AZgBpAGwAZQBHAGUAbgBlAHIAZQBsACAAUgBHAEIALQBiAGUAcwBrAHIAaQB2AGUAbABzAGV0ZXh0AAAAAENvcHlyaWdodCAyMDA3IEFwcGxlIEluYy4sIGFsbCByaWdodHMgcmVzZXJ2ZWQuAFhZWiAAAAAAAADzUgABAAAAARbPWFlaIAAAAAAAAHRNAAA97gAAA9BYWVogAAAAAAAAWnUAAKxzAAAXNFhZWiAAAAAAAAAoGgAAFZ8AALg2Y3VydgAAAAAAAAABAc0AAHNmMzIAAAAAAAEMQgAABd7///MmAAAHkgAA/ZH///ui///9owAAA9wAAMBs/+EAdEV4aWYAAE1NACoAAAAIAAQBGgAFAAAAAQAAAD4BGwAFAAAAAQAAAEYBKAADAAAAAQACAACHaQAEAAAAAQAAAE4AAAAAAAAASAAAAAEAAABIAAAAAQACoAIABAAAAAEAAAEAoAMABAAAAAEAAADAAAAAAP/bAEMAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/bAEMBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/AABEIAMABAAMBEQACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AP7+KACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoA/9k="}, files={};
    for(var key of Object.keys(template))files[key]=Uint8Array.from(atob(template[key]),function(c){return c.charCodeAt(0);});
    var w=pack.width,h=pack.height,linkList=pack.links||[];
    // PPT 中不仅保留原位置的透明点击热区，还在图下方列出可见、可点击的链接清单。
    // 这样用户能看见链接文字，不会出现“链接存在但看不出来”的情况。
    var footer=linkList.length?34+24*linkList.length:0, scale=Math.min(9144000/Math.max(w,1),36576000/Math.max(h+footer,1));
    var em=function(v){return Math.round(v*scale);}, W=Math.max(914400,em(w)),H=Math.max(914400,em(h+footer)), shapes='',rels='';
    var rbase='http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
    var useVector=true;
    function relationship(id,type,target,external){return '<Relationship Id="'+id+'" Type="'+rbase+type+'" Target="'+escAttr(target)+'"'+(external?' TargetMode="External"':'')+'/>';}
    rels+=relationship('rId1','slideLayout','../slideLayouts/slideLayout7.xml')+relationship('rId2','image','../media/image1.png')+(useVector?relationship('rId3','image','../media/card.svg'):'');
    var id=2;
    function xfrm(x,y,ww,hh){return '<a:xfrm><a:off x="'+em(x)+'" y="'+em(y)+'"/><a:ext cx="'+Math.max(1,em(ww))+'" cy="'+Math.max(1,em(hh))+'"/></a:xfrm>';}
    shapes+='<p:pic><p:nvPicPr><p:cNvPr id="'+id+++'" name="Card SVG with PNG fallback"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rId3"/></a:ext></a:extLst></a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>'+xfrm(0,0,w,h)+'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>';
    linkList.forEach(function(l,i){
      var rid='rId'+(4+i); rels+=relationship(rid,'hyperlink',l.href,true);
      // 原图中的链接区域：置于矢量图之上，保留点击能力但尽量不改变视觉。
      (l.rects||[]).forEach(function(r){
        var x=Math.max(0,r.x),y=Math.max(0,r.y),ww=Math.min(r.x+r.w,w)-x,hh=Math.min(r.y+r.h,h)-y;
        if(ww<=0||hh<=0)return;
        var label=escAttr((l.label||l.href).slice(0,180));
        shapes+='<p:sp><p:nvSpPr><p:cNvPr id="'+id+++'" name="Link hit area '+(i+1)+'"><a:hlinkClick r:id="'+rid+'" tooltip="'+label+'"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>'+xfrm(x,y,ww,hh)+'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="500"/></a:srgbClr></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>';
      });
      // 始终显示链接文字，且文字本身带原生 PowerPoint 超链接。
      var y=h+10+i*24, labelText=(l.label||l.href).slice(0,150), safeLabel=escXml(labelText), safeTip=escAttr(labelText);
      shapes+='<p:sp><p:nvSpPr><p:cNvPr id="'+id+++'" name="Link '+(i+1)+' - '+safeTip+'"><a:hlinkClick r:id="'+rid+'" tooltip="'+safeTip+'"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>'+xfrm(8,y,w-16,22)+'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="none" lIns="2" tIns="0" rIns="2" bIns="0" anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="l"/><a:r><a:rPr lang="zh-CN" sz="1000" u="sng"><a:solidFill><a:srgbClr val="1465AD"/></a:solidFill><a:hlinkClick r:id="'+rid+'"/></a:rPr><a:t>'+safeLabel+'</a:t></a:r></a:p></p:txBody></p:sp>';
    });
    files['ppt/slides/slide1.xml']='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'+shapes+'</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
    files['ppt/slides/_rels/slide1.xml.rels']='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+rels+'</Relationships>';
    files['ppt/presentation.xml']=("<?xml version='1.0' encoding='UTF-8' standalone='yes'?>\n<p:presentation xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" saveSubsetFonts=\"1\" autoCompressPictures=\"0\"><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId7\"/></p:sldIdLst><p:sldSz cx=\"9144000\" cy=\"6858000\" type=\"screen4x3\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/><p:defaultTextStyle><a:defPPr><a:defRPr lang=\"en-US\"/></a:defPPr><a:lvl1pPr marL=\"0\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl1pPr><a:lvl2pPr marL=\"457200\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl2pPr><a:lvl3pPr marL=\"914400\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl3pPr><a:lvl4pPr marL=\"1371600\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl4pPr><a:lvl5pPr marL=\"1828800\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl5pPr><a:lvl6pPr marL=\"2286000\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl6pPr><a:lvl7pPr marL=\"2743200\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl7pPr><a:lvl8pPr marL=\"3200400\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl8pPr><a:lvl9pPr marL=\"3657600\" algn=\"l\" defTabSz=\"457200\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl9pPr></p:defaultTextStyle></p:presentation>").replace(/<p:sldSz\b[^>]*\/>/,'<p:sldSz cx="'+W+'" cy="'+H+'" type="custom"/>');
    files['[Content_Types].xml']=("<?xml version='1.0' encoding='UTF-8' standalone='yes'?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"bin\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.printerSettings\"/><Default Extension=\"jpeg\" ContentType=\"image/jpeg\"/><Default Extension=\"png\" ContentType=\"image/png\"/><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/docProps/app.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.extended-properties+xml\"/><Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/><Override PartName=\"/ppt/presProps.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presProps+xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout10.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout11.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout2.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout3.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout4.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout5.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout6.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout7.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout8.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout9.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/><Override PartName=\"/ppt/tableStyles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml\"/><Override PartName=\"/ppt/theme/theme1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.theme+xml\"/><Override PartName=\"/ppt/viewProps.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml\"/></Types>").replace('</Types>','<Default Extension="svg" ContentType="image/svg+xml"/></Types>');
    if(useVector)files['ppt/media/card.svg']=pack.svg;
    files['ppt/media/image1.png']=new Uint8Array(await (await svgToPngBlob(pack.svg,w,h)).arrayBuffer());
    return pptZip(files);
  }

  function reportText(pack){
    return '图片 '+pack.imageCount+'（内嵌位图 '+pack.embeddedRasterCount+'），链接 '+pack.links.length+
      (pack.failedImages?'，图片读取失败 '+pack.failedImages:'')+(pack.unknownLinks?'，无公开地址的链接 '+pack.unknownLinks:'');
  }
  function htmlExport(pack) {
    var links=pack.links.map(function(l){return '<li><a href="'+escAttr(l.href)+'" target="_blank" rel="noopener noreferrer">'+escXml(l.label||l.href)+'</a><small>'+escXml(l.href)+'</small></li>';}).join('');
    var overlayLinks=[];
    (pack.links||[]).forEach(function(l){
      (l.rects||[]).forEach(function(r){
        if(!(r.w>0&&r.h>0)||!(pack.width>0&&pack.height>0))return;
        var left=(r.x/pack.width*100),top=(r.y/pack.height*100),width=(r.w/pack.width*100),height=(r.h/pack.height*100);
        overlayLinks.push('<a class="svg-link-hit" href="'+escAttr(l.href)+'" target="_blank" rel="noopener noreferrer" aria-label="'+escAttr(l.label||l.href)+'" title="'+escAttr(l.label||l.href)+'" style="left:'+left+'%;top:'+top+'%;width:'+width+'%;height:'+height+'%"></a>');
      });
    });
    var warns=(pack.warnings||[]).map(function(w){return '<li>'+escXml(w)+'</li>';}).join('');
    var stage='<div class="svg-stage">'+pack.svg+overlayLinks.join('')+'</div>';
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+escXml(pack.baseName)+'</title><style>*{box-sizing:border-box}body{font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#1e293b;margin:0;padding:28px}main{max-width:1200px;margin:auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;box-shadow:0 8px 30px rgba(15,23,42,.06)}.svg-stage{position:relative;width:100%;aspect-ratio:'+round2(pack.width)+' / '+round2(pack.height)+';overflow:hidden}.svg-stage>svg{position:absolute;inset:0;width:100%;height:100%;display:block;max-width:100%;z-index:1}.svg-link-hit{position:absolute;display:block;z-index:2;background:transparent;cursor:pointer}.svg-link-hit:hover{outline:1px solid rgba(37,99,235,.35);background:rgba(59,130,246,.06)}aside{border-top:1px solid #e2e8f0;margin-top:24px;padding-top:16px}small{display:block;color:#64748b;overflow-wrap:anywhere;font-size:12px}li{margin:10px 0;padding-left:2px}a{color:#1769aa;text-decoration:none}a:hover{text-decoration:underline;color:#0f4f86}h2{font-size:16px;margin:18px 0 8px}@media print{body{background:#fff;padding:0}main{border:0;box-shadow:none}aside{break-before:page}}</style></head><body><main>'+stage+'<aside><p>'+escXml(reportText(pack))+'</p>'+(links?'<h2>可点击链接</h2><ol>'+links+'</ol>':'')+(warns?'<h2>未完整导出的内容</h2><ul>'+warns+'</ul>':'')+'</aside></main></body></html>';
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
    if (!clipboardReady()) throw new Error('浏览器不支持写入富文本剪贴板');
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' })
    })]);
    return 'text/html';
  }

  // 把一个小节还原成可粘贴的 HTML（表格保持 <table>）与纯文本
  function buildSectionHtml(heading) {
    var els = collectSectionElements(heading);
    var set = new Set(els);
    var box = document.createElement('div');
    var lines = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el !== heading && set.has(el.parentElement)) continue;   // 只取最外层块
      if (el.tagName === 'TABLE') {
        var rows = el.querySelectorAll('tr');
        for (var r = 0; r < rows.length; r++) {
          var cells = rows[r].children;
          var tmp = [];
          for (var c = 0; c < cells.length; c++) tmp.push((cells[c].textContent || '').replace(/\s+/g, ' ').trim());
          lines.push(tmp.join('\t'));
        }
      } else {
        var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) lines.push(t);
      }
      var clone = el.cloneNode(true);
      var bars = clone.querySelectorAll ? clone.querySelectorAll('[' + TOOLBAR + ']') : [];
      for (var k = 0; k < bars.length; k++) bars[k].remove();
      if (clone.removeAttribute) {
        clone.removeAttribute(SECTION_MARK);
        clone.removeAttribute(MARK);
        if (clone.style && clone.style.position === 'relative') clone.style.position = '';
        if (clone.getAttribute('style') === '') clone.removeAttribute('style');
      }
      if (clone.tagName === 'TABLE') {
        clone.style.cssText += ';border-collapse:collapse;';
        var cells2 = clone.querySelectorAll('th,td');
        for (var q = 0; q < cells2.length; q++) {
          cells2[q].style.cssText += ';border:1px solid #c9c9c9;padding:5px 9px;text-align:left;vertical-align:middle;';
        }
      }
      box.appendChild(clone);
    }
    return { html: box.innerHTML, text: lines.join('\n') };
  }

  // 含表格的智能卡片 → 也可按 HTML 表格复制
  function buildCardHtml(card) {
    var clone = card.cloneNode(true);
    var bars = clone.querySelectorAll('[' + TOOLBAR + ']');
    for (var k = 0; k < bars.length; k++) bars[k].remove();
    clone.removeAttribute(MARK);
    var tables = clone.querySelectorAll('table');
    for (var t = 0; t < tables.length; t++) {
      tables[t].style.cssText += ';border-collapse:collapse;';
      var cells = tables[t].querySelectorAll('th,td');
      for (var q = 0; q < cells.length; q++) {
        cells[q].style.cssText += ';border:1px solid #c9c9c9;padding:5px 9px;text-align:left;vertical-align:middle;';
      }
    }
    var lines = [];
    var rows = card.querySelectorAll('tr');
    for (var r = 0; r < rows.length; r++) {
      var cs = rows[r].children, tmp = [];
      for (var c = 0; c < cs.length; c++) tmp.push((cs[c].textContent || '').replace(/\s+/g, ' ').trim());
      lines.push(tmp.join('\t'));
    }
    if (!lines.length) lines.push((card.textContent || '').replace(/\s+/g, ' ').trim());
    return { html: clone.innerHTML, text: lines.join('\n') };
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

  // 四种复制操作使用不同的语义图标：内容/表格、SVG 矢量、PNG 图片、SVG 源码。
  var ICON_COPY = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6.2" y="5.8" width="10" height="11" rx="1.8"/><path d="M13.2 5.8V4.5A1.8 1.8 0 0 0 11.4 2.7H4.8A1.8 1.8 0 0 0 3 4.5v8A1.8 1.8 0 0 0 4.8 14.3h1.4"/><path d="M8.8 9.2h4.8M8.8 12h4.8"/></svg>';
  var ICON_COPY_SVG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.2 5.2H4.8A1.8 1.8 0 0 0 3 7v8.2A1.8 1.8 0 0 0 4.8 17h8.4a1.8 1.8 0 0 0 1.8-1.8v-2.4"/><path d="M8.2 11.8 16.8 3.2M11.4 3.2h5.4v5.4"/><path d="m6.4 9.2 1.8 1.8-1.8 1.8"/></svg>';
  var ICON_COPY_PNG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.8" y="3.8" width="14.4" height="12.4" rx="2"/><circle cx="7.1" cy="7.6" r="1.35"/><path d="m4.2 14 3.5-3.5 2.4 2.2 2.1-2 3.6 3.3"/></svg>';
  var ICON_COPY_SOURCE = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.2 5.2-4 4.8 4 4.8M12.8 5.2l4 4.8-4 4.8M11.2 3.8 8.8 16.2"/></svg>';
  var ICON_DOWNLOAD = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.6"/><path d="M4.7 7.3 8 10.6l3.3-3.3"/><path d="M2.8 13.3h10.4"/></svg>';
  var ICON_PPTX = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="2" y="3" width="16" height="12" rx="2"/><path d="M7 18h6m-3-3v3M7 12V6h3a2 2 0 0 1 0 4H7"/></svg>';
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
    bar.appendChild(makeButton('copy-svg', '复制整卡 SVG 矢量图', ICON_COPY_SVG));
    bar.lastChild.title = '复制整卡 SVG 矢量图（优先用于 PPT 取消组合）';
    bar.appendChild(makeButton('copy-png', '复制整卡 PNG 图片', ICON_COPY_PNG));
    bar.lastChild.title = '复制整卡 PNG 图片（备用，不可取消组合）';
    bar.appendChild(makeButton('copy-source', '复制整卡 SVG 源码', ICON_COPY_SOURCE));
    bar.lastChild.title = '复制整卡 SVG 源码（文本，可用于代码编辑）';
    bar.appendChild(makeButton('download', '下载整卡 SVG（.svg）', ICON_DOWNLOAD));
    bar.appendChild(makeButton('download-html','下载 HTML（可点击链接与内嵌图片）',ICON_HTML));
    bar.appendChild(makeButton('download-pptx','下载 PPTX（SVG 矢量主图，可尝试取消组合）',ICON_PPTX));
    card.insertBefore(bar, card.firstChild);
    applyExportPrefs(bar);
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
    var copyLabel = prof.table ? '复制该节（表格/文字）' : '复制该节 SVG';
    var copyTitle = prof.table ? '复制该节（表格/文字，可直接粘贴到 PPT、Word、Excel）' : '复制该节 SVG 矢量图';
    if (prof.table) { bar.appendChild(makeButton('copy', copyLabel, ICON_COPY)); bar.lastChild.title = copyTitle; }
    bar.appendChild(makeButton('copy-svg', '复制该节 SVG 矢量图', ICON_COPY_SVG));
    bar.lastChild.title = '复制该节 SVG 矢量图（优先用于 PPT 取消组合）';
    bar.appendChild(makeButton('copy-png', '复制该节 PNG 图片', ICON_COPY_PNG));
    bar.lastChild.title = '复制该节 PNG 图片（备用，不可取消组合）';
    bar.appendChild(makeButton('copy-source', '复制该节 SVG 源码', ICON_COPY_SOURCE));
    bar.lastChild.title = '复制该节 SVG 源码（文本，可用于代码编辑）';
    bar.appendChild(makeButton('download', '下载该节 SVG（.svg）', ICON_DOWNLOAD));
    bar.appendChild(makeButton('download-html','下载 HTML（可点击链接与内嵌图片）',ICON_HTML));
    bar.appendChild(makeButton('download-pptx','下载 PPTX（SVG 矢量主图，可尝试取消组合）',ICON_PPTX));
    if (h.parentNode) h.parentNode.insertBefore(bar, h.nextSibling);
    applyExportPrefs(bar);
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
    t.textContent=action+'\n'+reportText(pack)+(pack.warnings.length?'\n部分内容未完整导出，HTML 清单中有说明。':'')+'\n点击关闭';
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
      var built = await (card ? buildCardSvg(card) : buildSectionSvg(heading));
      if (!built.svg) throw new Error('没有可导出的内容');
      if (built.warnings && built.warnings.length) console.warn('[整卡导出]', built.warnings);
      var warningSuffix = built.warnings && built.warnings.length ? '（有 '+built.warnings.length+' 项需检查，详情见控制台）' : '';
      if (act === 'download-pptx') {
        var ppt=await makePptx(built);
        saveFile(ppt,built.baseName+'-可点击整卡.pptx','application/vnd.openxmlformats-officedocument.presentationml.presentation');
        flashButton(btn,ICON_DONE,'已下载 PPTX；'+reportText(built));showExportStatus(built,'PPTX 已下载（原生可点击链接）\nSVG 矢量作为主图嵌入，PNG 仅作兼容预览；在 PowerPoint 中可尝试右键「转换为形状」。照片等原始位图仍保持位图。');
      } else if (act === 'download-html') {
        saveFile(htmlExport(built),built.baseName+'-可点击整卡.html','text/html;charset=utf-8');
        flashButton(btn,ICON_DONE,'已下载 HTML；'+reportText(built));showExportStatus(built,'HTML 已下载');
      } else if (act === 'copy-svg') {
        var vectorMethod = await copySvgVector(built.svg);
        state.last = { act: act, kind: kind, mode: 'vector-svg', ok: true, method: vectorMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制整卡 SVG 矢量数据；请到 PPT 粘贴并测试「转换为形状」'+warningSuffix);showExportStatus(built,'SVG 已写入剪贴板');
      } else if (act === 'copy-source') {
        var sourceMethod = await copyText(built.svg);
        state.last = { act: act, kind: kind, mode: 'svg-source', ok: true, method: sourceMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制 SVG 源码（' + built.svg.length + ' 字符）');
      } else if (act === 'copy-png') {
        var pngMethod = await copyImage(built.svg, built.width, built.height);
        state.last = { act: act, kind: kind, mode: 'png', ok: true, method: pngMethod, chars: built.svg.length, filename: built.filename, at: Date.now() };
        flashButton(btn, ICON_DONE, '已复制 PNG（仅图片，不可取消组合）');
      } else if (act === 'copy') {
        var how, msg, mode, imgErr;
        if (ev.altKey) {                      // 按住 Alt 点复制 = 复制 SVG 源码
          how = await copyText(built.svg);
          mode = 'svg-source';
          msg = '已复制 SVG 源码（' + built.svg.length + ' 字符）';
        } else if (heading && built.tableCount) {
          var pack = buildSectionHtml(heading);
          how = await copyHtml(pack.html, pack.text);
          mode = 'html';
          msg = '已复制为表格/文字，可直接粘贴到 PPT、Word、Excel';
        } else if (card && card.querySelector('table')) {
          var pack2 = buildCardHtml(card);
          how = await copyHtml(pack2.html, pack2.text);
          mode = 'html';
          msg = '已复制为表格/文字，可直接粘贴到 PPT、Word、Excel';
        } else {
          how = await copyImage(built.svg, built.width, built.height);
          mode = 'image';
          msg = '已复制 PNG 图片（' + built.width + '×' + built.height + '）';
        }
        state.last = { act: act, kind: kind, mode: mode, ok: true, method: how, chars: built.svg.length, filename: built.filename, imageError: imgErr || null, at: Date.now() };
        flashButton(btn, ICON_DONE, msg);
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

  registerPreferenceMenu();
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
    summary: '已为 ' + decorated + '/' + svgCards.length + ' 张可导出的智能卡片/Box、' + state.sections.size + ' 个含表格/图形的标题区块添加导出工具栏；HTML/PPT 下载入口可在 Tampermonkey 脚本菜单中设置，默认关闭',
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
