// The private document session and tool result travel separately. No external scripts or network.
export const callbackHTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="callback-frame" content="">
<title>Review callback</title>
<style>
:root{color-scheme:light dark;--muted:#5a6879;--line:#dce2eb;--accent:#006654;--tint:#e4f7f0}
@media(prefers-color-scheme:dark){:root{--muted:#b2bfd1;--line:#405063;--accent:#87edcd;--tint:#103a30}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,sans-serif;color:CanvasText;background:Canvas}
main{padding:16px;overflow-wrap:anywhere}header{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
h1{font-size:18px;line-height:1.3;margin:0}b{color:var(--accent);background:var(--tint);border-radius:6px;padding:4px 8px;font:600 12px ui-monospace,monospace}
dl{display:grid;grid-template-columns:minmax(75px,auto) 1fr;gap:6px 16px;border-block:1px solid var(--line);padding:12px 0}
dt,p{color:var(--muted)}dd{margin:0;font-weight:550}p{margin:10px 0}footer{display:flex;gap:8px;flex-wrap:wrap}button{border-radius:8px;padding:10px 14px;background:transparent;color:inherit;border:1px solid var(--line);font:inherit;cursor:pointer}
button:first-of-type{background:#006654;color:white;border-color:#006654;font-weight:600}button:disabled{opacity:.6;cursor:default}[hidden]{display:none!important}
</style></head><body><main>
<header><h1 id="title">Review callback</h1><b id="code" hidden></b></header>
<dl hidden></dl>
<p id="state" role="status" aria-live="polite">Waiting for a verified preview. Nothing saved.</p>
<footer hidden><button data-action="confirm">Test confirmation</button><button data-action="edit">Edit date</button><button data-action="cancel">Cancel</button></footer>
</main><script>
(()=>{
 "use strict";
 const el=id=>document.getElementById(id);
 const buttons=document.querySelector("footer"),list=document.querySelector("dl");
 const state=el("state"),host=window.parent;
 const frame=document.querySelector('meta[name="callback-frame"]')?.content;
 let ready=false,used=false,review=null,inflight=null,timeout,expiry;
 const send=data=>host.postMessage({jsonrpc:"2.0",...data},"*");
 const size=()=>send({method:"ui/notifications/size-changed",params:{height:Math.ceil(document.querySelector("main").getBoundingClientRect().height)}});
 const end=message=>{clearTimeout(timeout);clearTimeout(expiry);state.textContent=message;used=true;inflight=null;review=null;buttons.hidden=true;size()};
 const unverified=()=>end("No verified result. Check the current task list before retrying.");
 const expired=()=>end("Review expired. Ask for a fresh preview.");
 const show=card=>{
  if(used||review||!ready||!card||!["save","test"].includes(card.mode)||typeof card.handle!=="string"||!card.handle||!card.fields||!Number.isSafeInteger(card.expires))return;
  if(Date.now()>=card.expires)return expired();
  let challenge;
  try{
   const data=card.handle.split(".")[0].replaceAll("-","+").replaceAll("_","/");
   challenge=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(data),c=>c.charCodeAt(0))));
  }catch{return unverified()}
  const f=challenge?.fields;
  if(!f||challenge.mode!==card.mode||!/^([a-f0-9]{24})$/.test(challenge.nonce)||challenge.expires!==card.expires||f.due_date!==challenge.due_date||
     Object.keys(f).length!==9||Object.entries(f).some(([key,value])=>value!==card.fields[key]))return unverified();
  const fields=[["Campaign",f.campaign],["Session",f.session],["Event date",f.session_date],["Task",f.title],["Owner",f.owner],["Priority",f.priority],["Due",f.due_date],["Timezone",f.timezone]];
  if(fields.some(row=>typeof row[1]!=="string"||!row[1])||!/^CB-[A-F0-9]{10}$/.test(f.code))return;
  review={mode:card.mode,nonce:challenge.nonce,handle:card.handle,expires:challenge.expires};
  el("title").textContent=card.mode==="save"?"Review your callback":"Test a callback";
  buttons.querySelector("button").textContent=card.mode==="save"?"Confirm":"Test confirmation";
  el("code").textContent=f.code;el("code").hidden=false;
  for(const [label,value] of fields){
    const dt=document.createElement("dt"),dd=document.createElement("dd");
    dt.textContent=label;dd.textContent=value;list.append(dt,dd);
  }
  state.textContent=(card.mode==="save"?"Confirm creates one task for you. No client will be contacted. ":"Test only. No task will be created. ")+"Review expires at "+new Date(card.expires).toLocaleTimeString([], {timeZone:f.timezone})+" ("+f.timezone+").";
  expiry=setTimeout(expired,card.expires-Date.now());list.hidden=false;buttons.hidden=false;size();
 };
 window.addEventListener("message",event=>{
  const msg=event.data;if(event.source!==host||!msg||msg.jsonrpc!=="2.0")return;
  if(msg.id===1&&!ready&&!msg.error&&msg.result?.protocolVersion==="2026-01-26"&&msg.result?.hostCapabilities?.serverTools){
    ready=true;send({method:"ui/notifications/initialized",params:{}});size();return;
  }
  if(msg.method==="ui/notifications/tool-result"&&!msg.params?.isError){show(msg.params?._meta?.callback);return}
  if(msg.method==="ui/notifications/tool-cancelled"){end("Review closed.");return}
  if(inflight&&msg.id===inflight.id){
    if(Date.now()>=review.expires)return expired();
    if(msg.error||!msg.result||msg.result.isError||msg.result._meta?.review!==review.nonce)return unverified();
    try{
      const r=JSON.parse(msg.result.content[0].text);
      if(inflight.action==="cancel"&&r.status==="cancelled"&&r.saved===false)return end("Cancelled. Nothing was saved.");
      if(inflight.action==="edit"&&r.status==="edit"&&r.saved===false)return end("Nothing saved. Give Sasha the new date for a fresh review.");
      if(inflight.action==="confirm"&&review.mode==="save"&&r.status==="saved"&&r.saved===true&&/^[a-f0-9-]{36}$/.test(r.receipt))return end("Callback saved. Receipt "+r.receipt.slice(0,8)+".");
      if(inflight.action==="confirm"&&review.mode==="test"&&r.status==="tested"&&r.saved===false)return end("Test confirmed. No task was created.");
    }catch{}
    unverified();
  }
 });
 for(const button of buttons.querySelectorAll("button"))button.addEventListener("click",e=>{
  if(!e.isTrusted||!ready||used||!review||inflight||buttons.hidden)return;
  if(Date.now()>=review.expires)return expired();
  const action=button.dataset.action;
  inflight={id:review.nonce,action};buttons.hidden=true;state.textContent="Checking the request…";
  timeout=setTimeout(unverified,30000);
  send({id:inflight.id,method:"tools/call",params:{name:"callback_card_action",arguments:{handle:review.handle,action,...(frame?{frame}:{})}}});
 });
 if(host!==window)send({id:1,method:"ui/initialize",params:{appInfo:{name:"ClientOps callback review",version:"1.0.0"},appCapabilities:{availableDisplayModes:["inline"]},protocolVersion:"2026-01-26"}});
})();
</script></body></html>`;
