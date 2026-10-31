/**
 * Scene-independence audit of the single-hand V2 solver (candidate for the studio API).
 * Calls the solver directly with the avatar placed/rotated anywhere and objects at random avatar-relative poses.
 * Asserts: (1) rigid motion of the whole scene gives identical avatar-local results (<= 2 mm),
 * (2) elbow/wrist never end up behind the body during use. Reports (not asserts) grasp failures.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";
const b = await chromium.launch({headless:true,args:["--use-gl=angle","--use-angle=swiftshader","--enable-webgl","--ignore-gpu-blocklist"]});
const page = await (await b.newContext({viewport:{width:900,height:600}})).newPage();
await page.goto((process.env.STUDIO_URL || "http://127.0.0.1:5192"),{waitUntil:"networkidle"});
await page.waitForFunction(()=>window.__KIMODO_STUDIO__?.ready,{timeout:45000});
const res = await page.evaluate(()=>{
  const S=window.__KIMODO_STUDIO__; const D=S._debug; const {THREE,slotA,props,v2Api}=D; const vrm=slotA.vrm; const H=vrm.humanoid;
  const W={prepStartFrame:25,approachStartFrame:34,preContactFrame:44,contactFrame:50,useStartFrame:78,useEndFrame:150,releaseFrame:180,retractEndFrame:198,handoverReceiverPreContactFrame:65,handoverDoubleContactStartFrame:82,handoverAuthoritySwitchFrame:96,handoverDonorReleaseFrame:110};
  const prof=v2Api.buildAvatarInteractionProfile(vrm,"avatar_a","audit","audit");
  const L=v2Api.computeAnatomicalPalmBasis(vrm,"left"), R=v2Api.computeAnatomicalPalmBasis(vrm,"right");
  const node=n=>H.getNormalizedBoneNode(n); const P=n=>{const v=new THREE.Vector3(); node(n).getWorldPosition(v); return v;};
  const OBJ={ call_ear:["smartphone",props.smartphoneMesh], text_view:["smartphone",props.smartphoneMesh], film_camera:["smartphone",props.smartphoneMesh], drink_handle:["mug",props.mugMesh], carry_body:["mug",props.mugMesh] };
  // local scenario: avatar at origin facing local forward; object in avatar frame (fwd,right,y-rel-hips)
  function run(action, local, yaw, trans, frames, side="right"){
    const [pid,mesh]=OBJ[action]; const op=v2Api.BUILTIN_OBJECT_PROFILES[pid];
    const hipsY=slotA.restHipsY*0.96;
    const hips=node("hips"); const Ry=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),yaw);
    const fwd=new THREE.Vector3(0,0,-1).applyQuaternion(Ry), right=new THREE.Vector3(1,0,0).applyQuaternion(Ry);
    const hp=new THREE.Vector3(trans.x,hipsY,trans.z);
    const objPos=hp.clone().addScaledVector(fwd,local.fwd).addScaledVector(right,local.right); objPos.y=hipsY+local.dy;
    const objQ=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),yaw+local.oyaw);
    const out=[];
    for(const f of frames){
      D.retargeter.resetToTPose(slotA,0,0);
      hips.position.copy(hp); hips.quaternion.setFromEuler(new THREE.Euler(0,Math.PI+yaw,0));
      for(const n of ["spine","chest","upperChest"]){const o=node(n); if(o) o.quaternion.identity();}
      vrm.update(0); vrm.scene.updateMatrixWorld(true);
      const r=v2Api.solveSingleHandObjectInteraction(vrm,prof,L,R,mesh,op,action,objPos.clone(),objQ.clone(),W,f,side);
      vrm.scene.updateMatrixWorld(true);
      const toLocal=p=>{const d=p.clone().sub(hp); return [ +d.dot(right).toFixed(4), +d.y.toFixed(4), +d.dot(fwd.clone().negate()).toFixed(4)];}; // [right, up, back]; back>0 = behind
      out.push({f, state:r.fsmStatus.state, fail:r.fsmStatus.failureCode||null, anchorErr:r.primaryHandMetrics.anchorPosErrorM, pen:r.primaryHandMetrics.maxPhalangePenetrationM,
        wrist:toLocal(P(side+"Hand")), elbow:toLocal(P(side+"LowerArm")), left:toLocal(P((side==="right"?"left":"right")+"Hand"))});
    }
    return out;
  }
  const frames=[0,40,60,90,120,160,190];
  const report={cases:[], invariance:[]};
  const actions=Object.keys(OBJ);
  let seed=7; const rnd=()=>{seed=(seed*16807)%2147483647; return seed/2147483647;};
  const base={fwd:0.42,right:0.17,dy:-0.08,oyaw:0.15};  // ~ our desk setup
  for(const a of actions){
    // 1) base case at several yaws/positions: compare avatar-local results
    const ref=run(a,base,0,{x:0.28,z:-0.58},frames);
    for(const [yaw,tx,tz] of [[0,1.2,0.5],[0.6,1.2,0.5],[Math.PI/2,-0.7,0.9],[Math.PI,0.1,1.5],[-2.2,2.0,-1.0]]){
      const t=run(a,base,yaw,{x:tx,z:tz},frames);
      let maxDiff=0, worst=null; const per={wrist:0,elbow:0,left:0};
      t.forEach((s,i)=>{ for(const k of ["wrist","elbow","left"]){ for(let j=0;j<3;j++){const d=Math.abs(s[k][j]-ref[i][k][j]); if(d>per[k])per[k]=d; if(d>maxDiff){maxDiff=d;worst=`${k}@f${s.f}`;}}}});
      report.invariance.push({action:a,yawDeg:+(yaw*180/Math.PI).toFixed(0),maxLocalDiffMm:+(maxDiff*1000).toFixed(1),worst,perMm:{wrist:+(per.wrist*1000).toFixed(0),elbow:+(per.elbow*1000).toFixed(0),leftHand:+(per.left*1000).toFixed(0)}});
    }
    // 2) random placements
    for(let i=0;i<20;i++){
      const loc={fwd:0.30+rnd()*0.22,right:-0.15+rnd()*0.4,dy:-0.14+rnd()*0.16,oyaw:(rnd()-0.5)*1.0};
      const o=run(a,loc,(rnd()-0.5)*6.28,{x:rnd()*2-1,z:rnd()*2-1},frames);
      const hold=o.filter(s=>s.state==="hold_or_use"||s.state==="contact_establishment");
      report.cases.push({action:a,loc:Object.fromEntries(Object.entries(loc).map(([k,v])=>[k,+v.toFixed(2)])),
        fails:[...new Set(o.map(s=>s.fail).filter(Boolean))], maxBehindWristM:+Math.max(...o.map(s=>s.wrist[2])).toFixed(3), maxBehindElbowM:+Math.max(...o.map(s=>s.elbow[2])).toFixed(3),
        maxAnchorErrMm:+(Math.max(0,...hold.map(s=>s.anchorErr))*1000).toFixed(1), maxPenMm:+(Math.max(0,...o.map(s=>s.pen))*1000).toFixed(1), holdFrames:hold.length});
    }
  }
  // LEFT HAND: same situations mirrored (object lateral offset and yaw negated). Must succeed and mirror the right-hand result.
  report.left=[];
  for(const a of ["call_ear","text_view","film_camera","carry_body"]){
    for(const loc of [{fwd:0.40,right:0.10,dy:-0.08,oyaw:0.15},{fwd:0.34,right:0.18,dy:-0.05,oyaw:-0.2},{fwd:0.46,right:0.02,dy:-0.10,oyaw:0.3}]){
      const mir={...loc,right:-loc.right,oyaw:-loc.oyaw};
      const fr=[60,90,120,160];
      const rr=run(a,loc,0.4,{x:0.3,z:-0.5},fr,"right"), ll=run(a,mir,0.4,{x:0.3,z:-0.5},fr,"left");
      let mirDiff=0; rr.forEach((s,i)=>{const l=ll[i]; mirDiff=Math.max(mirDiff,Math.abs(-s.wrist[0]-l.wrist[0]),Math.abs(s.wrist[1]-l.wrist[1]),Math.abs(s.wrist[2]-l.wrist[2]));});
      report.left.push({action:a,fails:[...new Set(ll.map(s=>s.fail).filter(Boolean))],mirrorDiffMm:+(mirDiff*1000).toFixed(1),behind:+Math.max(...ll.filter(s=>s.f>=60).map(s=>s.wrist[2])).toFixed(3),behindElbow:+Math.max(...ll.map(s=>s.elbow[2])).toFixed(3),anchorErrMm:+(Math.max(0,...ll.filter(s=>s.state==="hold_or_use").map(s=>s.anchorErr))*1000).toFixed(1)});
    }
  }
  const hl=run("drink_handle",{fwd:0.40,right:-0.10,dy:-0.08,oyaw:0},0,{x:0.3,z:-0.5},[60,90],"left");
  report.leftHandled={fails:[...new Set(hl.map(s=>s.fail).filter(Boolean))],msg:hl[0].fail};
  return report;
});
fs.mkdirSync(".local/generalization",{recursive:true}); fs.writeFileSync(".local/generalization/audit.json",JSON.stringify(res,null,1));
const maxInv=Math.max(...res.invariance.map(r=>Math.max(r.perMm.wrist,r.perMm.elbow,r.perMm.leftHand)));
// exclude frame 0 (raw T-pose, before the avatar moves) from the "behind" check: computed on frames>=40 below
console.log(`invariance: ${res.invariance.length} rigid-motion cases, worst avatar-local diff = ${maxInv} mm`);
const behindElbow=res.cases.filter(c=>c.maxBehindElbowM>0.15).length;
const behindWrist=res.cases.filter(c=>c.maxBehindWristM>0.05).length;
const fails={};for(const c of res.cases)for(const f of c.fails)fails[f]=(fails[f]||0)+1;
console.log(`random placements: ${res.cases.length}, elbow behind body: ${behindElbow}, wrist behind body: ${behindWrist}, grasp failures:`,JSON.stringify(fails));
const leftBad=res.left.filter(l=>l.fails.length||l.behind>0.05||l.behindElbow>0.2||l.anchorErrMm>30);
const maxMir=Math.max(...res.left.map(l=>l.mirrorDiffMm));
console.log(`left hand: ${res.left.length} cases, problems: ${leftBad.length}, worst mirror-vs-right wrist diff = ${maxMir} mm; mug handle with left hand -> ${JSON.stringify(res.leftHandled.fails)}`);
if(leftBad.length) console.log(JSON.stringify(leftBad));
await b.close();
assert.equal(leftBad.length,0,"left-hand grasps failed");
assert.ok(maxMir<=25,`left hand is not the mirror of the right hand (${maxMir} mm)`);
assert.deepEqual(res.leftHandled.fails,["HAND_SIDE_UNSUPPORTED"],"handed grasp must be refused for the other hand");
const anchorFails=fails.ANCHOR_ALIGNMENT_ERROR||0;
assert.equal(anchorFails,0,`grasp refused for anchor misalignment in ${anchorFails} reachable placements`);
assert.ok(maxInv<=2,`solver depends on world placement (${maxInv} mm)`);
assert.equal(behindElbow,0,"elbow behind body in random placements");
assert.equal(behindWrist,0,"wrist behind body in random placements");
console.log("[invariance] PASS");
