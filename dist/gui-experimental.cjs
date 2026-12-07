"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const t=require("solid-js/web"),o=require("solid-js"),G=require("@opencode/plugin/gui"),Ue=require("@opencode/plugin/rpc"),he={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},N={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},recovery:{anyOf:[{type:"string"},{type:"null"}]},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","recovery","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil"],additionalProperties:!1},Be=Ue.Rpc.define({id:"antigravity-acp",methods:{getState:{input:he,output:N},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:N},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:N},resetSession:{input:he,output:N},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:N},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{}});var Le=t.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-actions>"),He=t.template("<p>"),Ge=t.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ne=t.template("<span class=agy-check-icon aria-hidden=true>"),Je=t.template("<button type=button class=agy-seg-btn><span>");const Ke="antigravity-acp",xe=1e4,J={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},re=[{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function ne(n){if(n instanceof Error)return n.message;if(typeof n=="string")return n;try{const m=JSON.stringify(n);return m===void 0?String(n):m}catch{return String(n)}}const Ve=`
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`,Qe=G.Plugin.define({setup(n){n.add(G.Style,Ve);const m=()=>n.client.rpc(Be),Y=new Map,K=new Set,z=new Set,j=new Map,S=new Set,O=new Map,R=new Map,V=new Map,Q=new Map,q=new Map,T=e=>{const r=(V.get(e)??0)+1;return V.set(e,r),r},P=e=>{let r=Y.get(e);return r||(r=o.createSignal(void 0),Y.set(e,r)),r},k=e=>({...e?{location:{directory:e}}:{},signal:n.signal}),F=(e,r,s)=>{if(s!==void 0){const b=Q.get(e)??0;if(s<b)return;Q.set(e,s)}else Q.set(e,V.get(e)??0);const[c,u]=P(e),l=o.untrack(c);K.add(e),j.delete(e),u(r),l?.starting&&!r.starting&&!r.connected&&S.delete(e),r.starting||R.delete(e),r.starting&&!n.signal.aborted&&o.untrack(()=>Z(e,void 0))},U=(e,r,s=!1)=>{if(!e||n.signal.aborted)return Promise.resolve();if(!s){if(K.has(e)||z.has(e))return Promise.resolve();const l=j.get(e);if(l!==void 0&&Date.now()-l<xe)return Promise.resolve()}const c=T(e);z.add(e);const u=m().getState({sessionID:e},k(r)).then(l=>{n.signal.aborted||F(e,l,c)}).catch(()=>{j.set(e,Date.now())}).finally(()=>{z.delete(e)});return q.set(e,u),u.finally(()=>{q.get(e)===u&&q.delete(e)}),u},we=(e,r)=>{if(!e||K.has(e)||z.has(e))return;const s=j.get(e);s!==void 0&&Date.now()-s<xe||queueMicrotask(()=>{o.untrack(()=>U(e,r,!1))})},Ce=(e,r)=>{if(!e||n.signal.aborted)return;if(S.has(e)){const c=o.untrack(()=>P(e)[0]());if(c?.connected||c?.starting)return;S.delete(e)}S.add(e);const s=T(e);m().warmSession({sessionID:e},k(r)).then(c=>{n.signal.aborted||(!c.starting&&!c.connected&&S.delete(e),F(e,c,s))}).catch(()=>{S.delete(e)})},Z=(e,r)=>{if(!e||n.signal.aborted||O.has(e))return;const s=R.get(e)??0;R.set(e,s+1);const c=Math.min(1500*Math.pow(2,s),12e3);O.set(e,setTimeout(()=>{if(O.delete(e),n.signal.aborted)return;if(!o.untrack(()=>P(e)[0]())?.starting){R.delete(e);return}const l=()=>U(e,r,!0),b=q.get(e);(b?b.then(l,l):l()).finally(()=>{if(n.signal.aborted)return;o.untrack(()=>P(e)[0]())?.starting&&o.untrack(()=>Z(e,r))})},c))};function Se(e){const r=o.createUniqueId(),[s,c]=o.createSignal(null),[u,l]=o.createSignal(!1),[b,B]=o.createSignal(!1),[w,v]=o.createSignal(null),[ke,ie]=o.createSignal(Date.now()),L=()=>e.session.id,W=()=>e.session.directory,h=()=>P(L())[0]();o.createEffect(()=>{const a=L(),i=W();o.untrack(()=>U(a,i,!0))}),o.createEffect(()=>{const a=h()?.cooldownUntil;if(!a||a<=Date.now())return;ie(Date.now());const i=setInterval(()=>{const g=Date.now();ie(g),g>=a&&clearInterval(i)},1e3);o.onCleanup(()=>clearInterval(i))});const I=()=>h()?.mode??"auto",$=()=>h()?.codeModeEnabled??!0,Ae=()=>re.find(a=>a.id===I())??re[0],D=()=>{const a=h()?.cooldownUntil;if(!a)return 0;const i=a-ke();return i>0?Math.ceil(i/1e3):0},Me=()=>{const a=h();return a?.busy||a?.starting?"busy":D()>0?"cooldown":a?.lastError?"error":a?.connected?"connected":"idle"},Pe=()=>{const a=h();if(a?.busy)return"Running";if(a?.starting)return"Starting...";const i=D();return i>0?`Cooldown · ${i}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},$e=()=>{const a=w();if(a)return{tone:"danger",text:a};const i=D(),g=h();if(i>0)return{tone:"warning",text:`Circuit breaker paused requests for ${i}s after upstream API error${g?.lastError?`: ${g.lastError}`:"."}`};if(g?.lastError)return{tone:"danger",text:g.lastError}},se=()=>{const a=h();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},_e=async a=>{if(s()!==null||I()===a)return;const i=L(),g=W();v(null),c(a);const _=T(i);try{const C=await m().setMode({sessionID:i,mode:a},k(g));F(i,C,_)}catch(C){v(ne(C))}finally{c(null)}},de=async a=>{if(u()||$()===a)return;const i=L(),g=W();v(null),l(!0);const _=T(i);try{const C=await m().setCodeMode({sessionID:i,codeModeEnabled:a},k(g));F(i,C,_),n.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(C){v(ne(C))}finally{l(!1)}},Ee=async()=>{if(b())return;const a=L(),i=W();v(null),B(!0);try{const g=await m().reloadModels({},k(i));U(a,i,!0),n.toast.show({title:"Antigravity models refreshed",description:`${g.modelCount} models available`,variant:"success"})}catch(g){v(ne(g))}finally{B(!1)}},le=`${r}-mode`,ce=`${r}-mode-hint`,ge=`${r}-bridge`,ee=`${r}-bridge-hint`;return(()=>{var a=Le(),i=a.firstChild,g=i.firstChild,_=g.firstChild,C=_.nextSibling,ze=g.nextSibling,je=ze.firstChild,X=i.nextSibling,ue=X.firstChild,Oe=ue.firstChild,te=ue.nextSibling,pe=te.nextSibling,be=X.nextSibling,fe=be.firstChild,ve=fe.firstChild,Re=ve.nextSibling,ae=fe.nextSibling,A=ae.firstChild,qe=A.firstChild,E=A.nextSibling,Te=E.firstChild,ye=ae.nextSibling,Fe=be.nextSibling;return t.insert(C,Pe),t.insert(je,se),t.insert(a,t.createComponent(o.Show,{get when(){return h()?.recovery},children:d=>(()=>{var f=He();return t.insert(f,d),f})()}),X),t.insert(a,t.createComponent(o.Show,{get when(){return $e()},children:d=>(()=>{var f=Ge(),M=f.firstChild,y=M.nextSibling;return t.insert(M,t.createComponent(n.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),t.insert(y,()=>d().text),t.effect(x=>{var p=d().tone,H=d().text;return p!==x.e&&t.setAttribute(f,"data-tone",x.e=p),H!==x.t&&t.setAttribute(f,"title",x.t=H),x},{e:void 0,t:void 0}),f})()}),X),t.setAttribute(Oe,"id",le),t.setAttribute(te,"aria-labelledby",le),t.insert(te,t.createComponent(o.For,{each:re,children:d=>{const f=()=>I()===d.id,M=()=>s()===d.id;return(()=>{var y=Je(),x=y.firstChild;return y.$$click=()=>{_e(d.id)},t.setAttribute(y,"aria-describedby",ce),t.insert(x,()=>d.label),t.insert(y,t.createComponent(o.Show,{get when(){return!M()},get fallback(){return t.createComponent(n.ui.Loader,{size:"small"})},get children(){return t.createComponent(o.Show,{get when(){return f()},get children(){var p=Ne();return t.insert(p,t.createComponent(n.ui.Icon,{name:"check-small",size:"small"})),p}})}}),null),t.effect(p=>{var H=f(),me=s()!==null;return H!==p.e&&t.setAttribute(y,"aria-pressed",p.e=H),me!==p.t&&(y.disabled=p.t=me),p},{e:void 0,t:void 0}),y})()}})),t.setAttribute(pe,"id",ce),t.insert(pe,()=>Ae().detail),t.setAttribute(ve,"id",ge),t.insert(Re,se),t.setAttribute(ae,"aria-labelledby",ge),A.$$click=()=>{de(!1)},t.setAttribute(A,"aria-describedby",ee),t.insert(A,t.createComponent(o.Show,{get when(){return t.memo(()=>!!u())()&&$()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),qe),E.$$click=()=>{de(!0)},t.setAttribute(E,"aria-describedby",ee),t.insert(E,t.createComponent(o.Show,{get when(){return t.memo(()=>!!u())()&&!$()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),Te),t.setAttribute(ye,"id",ee),t.insert(ye,()=>$()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),t.insert(Fe,t.createComponent(n.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return b()},class:"agy-action-btn",onClick:()=>{Ee()},get children(){return`Models (${h()?.modelCount??9})`}})),t.effect(d=>{var f=Me(),M=!$(),y=u(),x=$(),p=u();return f!==d.e&&t.setAttribute(_,"data-state",d.e=f),M!==d.t&&t.setAttribute(A,"aria-pressed",d.t=M),y!==d.a&&(A.disabled=d.a=y),x!==d.o&&t.setAttribute(E,"aria-pressed",d.o=x),p!==d.i&&(E.disabled=d.i=p),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),a})()}n.add(G.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Ke)return;const s=e.session.id,c=e.session.directory,[u]=o.untrack(()=>P(s));we(s,c),o.untrack(()=>Ce(s,c));const l=u(),b=l?.mode??"auto",B=!!(l?.cooldownUntil&&l.cooldownUntil>Date.now());l?.starting&&o.untrack(()=>Z(s,c));let w=`ACP · ${J[b]}`,v;return l?.busy?(w=`ACP · ${J[b]} · Running`,v="success"):l?.starting?w=`ACP · ${J[b]} · Starting...`:B?(w="ACP · Cooldown",v="warning"):l?.lastError?(w=`ACP · ${J[b]} · Error`,v="danger"):l?.connected&&(w=`ACP · ${J[b]} · Connected`,v="success"),{icon:"brain",label:w,title:"Antigravity ACP",tone:v}},menu:e=>Se(e)});const oe=()=>{const e=n.sessions.current();if(!e)return;const r=e.directory??e.location?.directory;return{sessionID:e.id,directory:r}};return n.add(G.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const e=oe();if(!e)return;const r=T(e.sessionID),s=await m().resetSession({sessionID:e.sessionID},k(e.directory));F(e.sessionID,s,r),n.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),n.add(G.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const e=oe(),r=await m().reloadModels({},k(e?.directory));e&&U(e.sessionID,e.directory,!0),n.toast.show({title:"Antigravity models refreshed",description:`${r.modelCount} models available`,variant:"success"})}})),()=>{Y.clear(),K.clear(),z.clear(),j.clear(),S.clear(),V.clear(),Q.clear(),q.clear();for(const e of O.values())clearTimeout(e);O.clear(),R.clear()}}});t.delegateEvents(["click"]);exports.default=Qe;
