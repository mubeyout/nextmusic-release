'use strict';
const {randomBytes}=require('node:crypto');const {Readable}=require('node:stream');
// 音频扩展名 → MIME:网盘/WebDAV 上游常把音频误标 text/plain 或 octet-stream,媒体元素据此判 no supported source;按扩展名兜底
const AUDIO_MIME={mp3:'audio/mpeg',flac:'audio/flac',m4a:'audio/mp4',aac:'audio/aac',ogg:'audio/ogg',oga:'audio/ogg',wav:'audio/wav',ape:'audio/ape',wma:'audio/x-ms-wma',opus:'audio/opus',mka:'audio/x-matroska'};
function audioMimeOf(u){try{const ext=String(u||'').split('?')[0].split('.').pop().toLowerCase();return AUDIO_MIME[ext]||null;}catch(e){return null;}}
function contentTypeOf(up,url){const raw=up.headers.get('content-type')||'';const ct=raw.split(';')[0].trim().toLowerCase();if(ct&&!['text/plain','application/octet-stream','binary/octet-stream','application/unknown',''].includes(ct))return raw;return audioMimeOf(url)||raw;}
module.exports=function createGateway(verify){
 const sessions=new Map();
 const cleanup=setInterval(()=>{for(const [key,value]of sessions)if(value.exp<Date.now())sessions.delete(key);},60000);cleanup.unref();
 const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
 // [SSRF] 云厂商元数据链路固定地址,代理一律拦截;内网私网段保留(自托管第三方媒体服务常与本服务同机/同内网)
 const META_HOSTS=['169.254.169.254','fd00:ec2:254:169:254','metadata.google.internal'];
 const urlOf=value=>{const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw new Error('Only HTTP(S) URLs without embedded credentials are supported');const h=u.hostname.toLowerCase();if(META_HOSTS.includes(h))throw new Error('Blocked metadata endpoint');return u.href;};
 const headersOf=value=>{const headers={};for(const [key,v]of Object.entries(value||{})){if(!['host','connection','content-length','transfer-encoding','cookie','x-user-token','x-user-name','x-frontend-auth'].includes(key.toLowerCase()))headers[key]=String(v);}return headers;};
 const bodyOf=async req=>{const chunks=[];let total=0;for await(const c of req){total+=c.length;if(total>2*1024*1024)throw new Error('Request exceeds 2 MB');chunks.push(c);}return JSON.parse(Buffer.concat(chunks).toString('utf8'));};
 return async function(req,res){
  try{const path=new URL(req.url,'http://local').pathname;
   if(path.startsWith('/api/user/media/')){
    const session=sessions.get(path.slice('/api/user/media/'.length));if(!session||session.exp<Date.now())return json(res,401,{error:'Media session expired'});
    if(!['GET','HEAD'].includes(req.method))return json(res,405,{error:'Method not allowed'});
    const ctrl=new AbortController();res.on('close',()=>ctrl.abort());const baseHeaders={...session.headers};
    const wait=setTimeout(()=>ctrl.abort(),20000);let up;
    try{
     const headers={...baseHeaders};if(req.headers.range)headers.Range=req.headers.range;
     up=await fetch(session.url,{method:req.method,headers,signal:ctrl.signal});
     // 上游不支持 Range 时(500/416),去掉 Range 重试全量,避免媒体元素首字节拿不到
     if([500,416].includes(up.status)&&req.headers.range){try{up.body&&up.body.cancel&&up.body.cancel();}catch(e){}up=await fetch(session.url,{method:req.method,headers:baseHeaders,signal:ctrl.signal});}
    }finally{clearTimeout(wait);}const out={'Cache-Control':'private, no-store'};
    for(const name of ['content-length','content-range','accept-ranges','last-modified'])if(up.headers.has(name))out[name]=up.headers.get(name);
    const ct=contentTypeOf(up,session.url);if(ct)out['content-type']=ct;
    res.writeHead(up.status,out);if(req.method==='HEAD'||!up.body)return res.end();Readable.fromWeb(up.body).on('error',()=>res.destroy()).pipe(res);return;
   }
   // [291 老板令] 第三方媒体代理放开匿名:访客可连接自己的 Emby/Navidrome/WebDAV 等;鉴权可选,凭证/协议/大小/超时限制仍保留
   const username=verify(req)||'open';if(req.method!=='POST')return json(res,405,{error:'Method not allowed'});
   const body=await bodyOf(req),url=urlOf(body.url),headers=headersOf(body.headers);
   if(path==='/api/user/media'){
    // 媒体元素无法挂自定义头:短时效不透明 URL 携带上游凭证;匿名亦可创建会话
    if(sessions.size>=2000)return json(res,429,{error:'Too many active media sessions'});
    const id=randomBytes(24).toString('hex');sessions.set(id,{url,headers,username,exp:Date.now()+6*3600000});return json(res,200,{url:'/api/user/media/'+id});
   }
   if(path!=='/api/user/request')return json(res,404,{error:'Not found'});
   const method=String(body.method||'GET').toUpperCase();if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','PROPFIND','REPORT','MKCOL','MOVE','COPY'].includes(method))return json(res,400,{error:'Unsupported method'});
   const ctrl=new AbortController(),timeout=setTimeout(()=>ctrl.abort(),20000);
   try{const up=await fetch(url,{method,headers,body:['GET','HEAD'].includes(method)?undefined:body.body||undefined,signal:ctrl.signal});
    const chunks=[];let total=0;if(up.body){for await(const chunk of Readable.fromWeb(up.body)){total+=chunk.length;if(total>12*1024*1024){ctrl.abort();throw new Error('Response exceeds 12 MB');}chunks.push(chunk);}}
    const binary=Buffer.concat(chunks);return json(res,200,{status:up.status,headers:Object.fromEntries(up.headers),body:binary.toString('base64'),encoding:'base64'});
   }finally{clearTimeout(timeout);}
  }catch(error){if(!res.headersSent)json(res,error.name==='AbortError'?504:400,{error:error.message});else res.destroy();}
 };
};
