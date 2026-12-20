// Tests devices, the daily limit and payments on the live site with software keys. Run: node scripts/live-check.js
// It makes a throwaway wallet and uses one of the ten daily faucet claims for this internet connection.
const root=require("node:path").join(__dirname,"..")+"/",E=require(root+"node_modules/ethers"),crypto=require("node:crypto");
const {concat,toBeHex,getBytes,hexlify,keccak256,TypedDataEncoder,formatEther,parseEther,dataSlice,ZeroAddress}=E;
const coder=E.AbiCoder.defaultAbiCoder(),SITE=process.env.SITE||"https://orchidpay.app",HOST=new URL(SITE).host;
const c=require(root+"frontend/src/contracts/contracts.base-sepolia.json"),chainId=84532;
const p=new E.JsonRpcProvider("https://sepolia.base.org",chainId,{staticNetwork:true});
const C=n=>new E.Contract(c.contracts[n].address,c.contracts[n].abi,p);
const acct=new E.Interface(c.contracts.account.abi),N=0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const make=()=>{const k=crypto.generateKeyPairSync("ec",{namedCurve:"P-256"}),j=k.publicKey.export({format:"jwk"}),h=b=>"0x"+Buffer.from(b,"base64url").toString("hex").padStart(64,"0");return{priv:k.privateKey,x:h(j.x),y:h(j.y)}};
const id=k=>keccak256(coder.encode(["bytes32","bytes32"],[k.x,k.y]));
const sig=(k,m)=>{const b=crypto.sign("sha256",m,{key:k.priv,dsaEncoding:"ieee-p1363"});let s=BigInt(hexlify(b.subarray(32)));if(s>N/2n)s=N-s;return[hexlify(b.subarray(0,32)),toBeHex(s,32)]};
const dev=(k,h)=>concat([id(k),...sig(k,getBytes(h))]);
const pass=(k,h)=>{const cd=`{"type":"webauthn.get","challenge":"${Buffer.from(getBytes(h)).toString("base64url")}","origin":"${SITE}","crossOrigin":false}`,a=Buffer.concat([crypto.createHash("sha256").update(HOST).digest(),Buffer.from([0x1d,0,0,0,0])]);
 const [r,s]=sig(k,Buffer.concat([a,crypto.createHash("sha256").update(cd).digest()]));return coder.encode(["bytes32","bytes32","uint256","uint256","bytes","string"],[r,s,cd.indexOf('"challenge"'),cd.indexOf('"type"'),a,cd])};
async function api(path,body){const r=await fetch(SITE+path,{method:"POST",headers:{"content-type":"application/json",origin:SITE},body:JSON.stringify(body)});const t=await r.text();if(!r.ok)throw Error(r.status+" "+t.slice(0,250));return JSON.parse(t)}
const pair=(a,b)=>concat([toBeHex(a,16),toBeHex(b,16)]);
const T={PackedUserOperation:[["sender","address"],["nonce","uint256"],["initCode","bytes"],["callData","bytes"],["accountGasLimits","bytes32"],["preVerificationGas","uint256"],["gasFees","bytes32"],["paymasterAndData","bytes"]].map(([name,type])=>({name,type}))};
(async()=>{
 const key=make(),phone=make(),laptop=make(),thief=make(),me=await C("factory").addressOf(key.x,key.y,0),to=c.accounts.deployer;
 const bal=async()=>formatEther(await C("token").balanceOf(me));console.log("wallet",me);
 const wallet=new E.Contract(me,acct,p),self=(n,a)=>[me,0n,acct.encodeFunctionData(n,a)],pay=v=>[c.contracts.token.address,0n,C("token").interface.encodeFunctionData("transfer",[to,parseEther(v)])];
 async function send(device,calls){const first=(await p.getCode(me))==="0x",base=(await p.getBlock("latest")).baseFeePerGas;let max=base*2n+2000000n;if(max<10000000n)max=10000000n;
  const op={sender:me,nonce:(await C("entryPoint").getNonce(me,0)).toString(),initCode:first?concat([c.contracts.factory.address,C("factory").interface.encodeFunctionData("create",[key.x,key.y,0])]):"0x",callData:acct.encodeFunctionData("execute",["0x01"+"00".repeat(31),coder.encode(["tuple(address,uint256,bytes)[]"],[calls])]),accountGasLimits:pair(first?900000n:500000n,400000n),preVerificationGas:"50000",gasFees:pair(2000000n,max),paymasterAndData:"0x",signature:"0x"};
  const answer=await api("/api/sponsor",{op});if(answer.free)op.gasFees="0x"+"00".repeat(32);else op.paymasterAndData=answer.paymasterAndData;const {signature,...m}=op;
  const h=TypedDataEncoder.hash({name:"ERC4337",version:"1",chainId,verifyingContract:c.contracts.entryPoint.address},T,m);
  op.signature=concat([id(key),dev(device,h),pass(key,h)]);const r=await api("/api/relay",{type:"operation",op});await wait(5000);return r}
 const good=async(n,f)=>{try{const r=await f();console.log("PASS",n,r?.hash?"block "+r.block:r??"","| balance",await bal())}catch(e){console.log("FAIL",n,e.message)}};
 const bad=async(n,f)=>{try{await f();console.log("FAIL",n,"was accepted!")}catch(e){console.log("PASS refused:",n,"->",e.message)}};
 const ask=async d=>{const h=TypedDataEncoder.hash({name:"Meridian Wallet",version:"3",chainId,verifyingContract:me},{DeviceRequest:[{name:"dx",type:"bytes32"},{name:"dy",type:"bytes32"},{name:"nonce",type:"uint256"}]},{dx:d.x,dy:d.y,nonce:await wallet.deviceNonce()});const r=await api("/api/relay",{type:"device",device:{wallet:me,dx:d.x,dy:d.y,id:id(key),signature:pass(key,h)}});await wait(5000);return r};
 await good("faucet",async()=>{const at=Math.floor(Date.now()/1000);const F=(wallet,issuedAt)=>TypedDataEncoder.hash({name:"Meridian Faucet",version:"1",chainId,verifyingContract:c.contracts.token.address},{FaucetRequest:[{name:"wallet",type:"address"},{name:"issuedAt",type:"uint256"}]},{wallet,issuedAt});const r=await api("/api/faucet",{address:me,x:key.x,y:key.y,issuedAt:at,signature:pass(key,F(me,at))});await wait(5000);return r});
 await good("first payment approves phone",()=>send(phone,[self("approveDevice",[phone.x,phone.y]),pay("5")]));
 await bad("payment from unknown laptop",()=>send(laptop,[pay("1")]));
 await good("laptop asks",()=>ask(laptop));
 await bad("payment from waiting laptop",()=>send(laptop,[pay("1")]));
 await wait(45000);
 await good("phone approves laptop, sets limit 50",()=>send(phone,[self("approveDevice",[laptop.x,laptop.y]),self("setDailyLimit",[parseEther("50")])]));
 await good("laptop pays 20",()=>send(laptop,[pay("20")]));
 await wait(45000);
 await bad("laptop pays 40, above what is left",()=>send(laptop,[pay("40")]));
 await good("large payment queued",()=>send(laptop,[self("queuePayment",[to,parseEther("400")])]));
 await wait(45000);
 await good("thief asks",()=>ask(thief));
 await good("phone blocks thief",()=>send(phone,[self("removeDevice",[id(thief)])]));
 await bad("payment from blocked thief",()=>send(thief,[pay("1")]));
 console.log("devices",(await wallet.deviceIds()).length,"limit",formatEther(await wallet.dailyLimit()));
 console.log("relayer ETH",formatEther(await p.getBalance(c.accounts.relayer)),"gas fund",formatEther(await C("entryPoint").balanceOf(c.contracts.paymaster.address)));
})().catch(e=>{console.error(e);process.exit(1)});
