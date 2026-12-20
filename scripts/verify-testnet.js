// Checks that the live Base Sepolia contracts are connected correctly. Run: node scripts/verify-testnet.js
const root=require("node:path").join(__dirname,"..")+"/";const {JsonRpcProvider,formatEther,Contract,keccak256,concat,id,ZeroHash}=require(root+"node_modules/ethers");
(async()=>{const p=new JsonRpcProvider("https://sepolia.base.org",84532,{staticNetwork:true});const j=require(root+"frontend/src/contracts/contracts.base-sepolia.json"),c=j.contracts;const k=n=>new Contract(c[n].address,c[n].abi,p);const A=n=>c[n].address;
const ok=(n,v)=>console.log(v?"ok  ":"FAIL",n);const dep="0x22593b7f983C844208C8da1353E646BEc61D4945";
ok("supply 600M",formatEther(await k("token").totalSupply())==="600000000.0");
ok("faucet has MRD",Number(formatEther(await k("token").balanceOf(j.accounts.faucet)))>0);
ok("factory -> account",await k("factory").implementation()===A("account"));
ok("paymaster owner",await k("paymaster").owner()===A("timelock"));
ok("paymaster wired",await k("paymaster").router()===A("router")&&await k("paymaster").gasReserve()===A("gasReserve"));
ok("paymaster code hash",await k("paymaster").accountCodeHash()===keccak256(concat(["0x363d3d373d3d3d363d73",A("account"),"0x5af43d82803e903d91602b57fd5bf3"])));
ok("account -> paymaster/token",await k("account").paymaster()===A("paymaster")&&await k("account").token()===A("token"));
const t=k("timelock");ok("deployer not admin",!(await t.hasRole(ZeroHash,dep)));ok("governor proposes",await t.hasRole(id("PROPOSER_ROLE"),A("governor")));ok("deployer cannot propose",!(await t.hasRole(id("PROPOSER_ROLE"),dep)));ok("veto cancels",await t.hasRole(id("CANCELLER_ROLE"),A("veto"))&&await t.hasRole(id("CANCELLER_ROLE"),A("governor")));
ok("emission mints",await k("token").hasRole(id("MINTER_ROLE"),A("emission")));
console.log("gas fund",formatEther(await k("entryPoint").balanceOf(A("paymaster"))),"deployer",formatEther(await p.getBalance(dep)));
})()
