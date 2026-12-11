// LOGIC MODEL of the anonymous-poll tally constraint used in firestore.rules (tallyDeltaOk / votersDeltaOk).
// It is NOT the Firestore emulator: it checks that the arithmetic the rules enforce accepts every honest
// vote / change / removal and rejects forged tallies. The real rules still need the emulator (see report).
let pass=0,fail=0; const ok=(c,m)=>{c?pass++:fail++;console.log(c?"PASS":"FAIL",m)};
const IDS=[1,2,3,4,5,6,7,8].map(i=>"option_"+i), one=(s,k)=>s.includes(k)?1:0;
const tallyOk=(cb,ca,sb,sa)=>Object.keys(ca).every(k=>IDS.includes(k))&&IDS.every(k=>(ca[k]||0)===(cb[k]||0)+one(sa,k)-one(sb,k));
const votersOk=(vb,va,sb,sa)=>va===vb+(sa.length?1:0)-(sb.length?1:0);
const apply=(c,sb,sa)=>{const o={...c};IDS.forEach(k=>{const d=one(sa,k)-one(sb,k);if(d)o[k]=(o[k]||0)+d});return o};
let counts={},voters=0,ballot=[];
const vote=(next)=>{const nc=apply(counts,ballot,next),nv=voters+(next.length?1:0)-(ballot.length?1:0);
  const good=tallyOk(counts,nc,ballot,next)&&votersOk(voters,nv,ballot,next); counts=nc;voters=nv;ballot=next;return good};
ok(vote(["option_2"]),"first vote accepted"); ok(counts.option_2===1&&voters===1,"tally = 1 vote, 1 voter");
ok(vote(["option_3"]),"change vote accepted"); ok(counts.option_2===0&&counts.option_3===1&&voters===1,"change moves the vote, voters unchanged");
ok(vote(["option_3","option_5"]),"multi-choice add accepted"); ok(counts.option_5===1&&voters===1,"two selections, still one voter");
ok(vote([]),"remove vote accepted"); ok(voters===0&&Object.values(counts).every(v=>!v),"removal returns tally to zero");
ok(!tallyOk({option_1:0},{option_1:5},[],["option_1"]),"forged +5 rejected");
ok(!tallyOk({option_1:3},{option_1:2},[],[]),"decrement without ballot change rejected");
ok(!tallyOk({},{option_9:1},[],[]),"unknown option key rejected");
ok(!tallyOk({option_1:0,option_2:0},{option_1:1,option_2:1},[],["option_1"]),"extra +1 on another option rejected");
ok(!votersOk(0,3,[],["option_1"]),"forged voter count rejected");
console.log(`\n${pass} passed, ${fail} failed`);process.exit(fail?1:0);
