const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'..','pixel-brightness-filter.html'),'utf8');
const script=id=>html.match(new RegExp('<script id="'+id+'"[^>]*>([\\s\\S]*?)<\\/script>'))[1];
const workerSource=script('uniformWorkerSource');
class TestWorker {
  constructor(){this.stopped=false;this.context={self:{postMessage:data=>queueMicrotask(()=>{if(!this.stopped)this.onmessage?.({data});})}};vm.createContext(this.context);vm.runInContext(workerSource,this.context);}
  postMessage(data){queueMicrotask(()=>{if(!this.stopped)this.context.self.onmessage({data});});}
  terminate(){this.stopped=true;}
}
const writtenImages=[];
function element(){const classes=new Set(),attrs={};return {children:[],handlers:{},style:{removeProperty(key){delete this[key];}},value:'',textContent:'',hidden:false,width:1,height:1,classList:{add:c=>classes.add(c),remove:c=>classes.delete(c)},setAttribute(k,v){attrs[k]=v;},getAttribute(k){return attrs[k];},removeAttribute(k){delete attrs[k];},append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},addEventListener(k,fn){this.handlers[k]=fn;},getBoundingClientRect:()=>({width:640,height:320,left:0,top:0}),getContext:()=>new Proxy({},{get:(_,method)=>(...args)=>{if(method==='putImageData')writtenImages.push(args[0]);},set:()=>true}),checkValidity:()=>true,click(){this.clicked=true;}};}
const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
const context={document:{getElementById:get,createElement:element},window:{addEventListener(){}},Worker:TestWorker,Blob:class{},ImageData:class {constructor(data,width,height){Object.assign(this,{data,width,height});}},URL:{createObjectURL:()=> 'blob:test'},attachDrop(){},supported:f=>/\.tif$/i.test(f.name),decode:async file=>({naturalWidth:file.w,naturalHeight:file.h,values:Float64Array.from(file.values),source:{}}),formatValue:String,number:new Intl.NumberFormat('zh-CN')};
vm.createContext(context);vm.runInContext(script('uniformityUI'),context);
const evaluate=code=>vm.runInContext(code,context),settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-10,`${a} != ${b}`);
async function run(){
  const a={name:'A.tif',w:3,h:2,values:[1,2,3,3,4,5]},b={name:'B.tif',w:3,h:2,values:[2,4,6,6,8,10]};
  get('uniformAdd').onclick();assert.equal(get('uniformFile').clicked,true);
  await context.addUniformImages([a,b]);await settle();
  assert.equal(evaluate('uniformImages.length'),2);assert.equal(get('uniformImageCount').textContent,'2 张');
  assert.equal(evaluate('profileSeries().length'),2);assert.equal(evaluate('uniformImages[0].metric.n'),6);
  assert.equal(get('compareMetricRows').children.length,2);assert.equal(evaluate('activeUniformImage.file.name'),'A.tif');
  const metricBeforeColor=evaluate('JSON.stringify(uniformImages.map(item=>item.metric))'),idsBeforeColor=evaluate('uniform.id+":"+rowProfile.id');
  get('uniformColorToggle').onclick();await settle();assert.equal(get('uniformColorToggle').getAttribute('aria-pressed'),'true');assert.equal(get('uniformColorToggle').textContent,'原图显示');assert.equal(get('uniformColorLegend').hidden,false);assert.ok(writtenImages.length>0);assert.equal(get('uniformColorMin').textContent,'1');assert.equal(get('uniformColorMax').textContent,'5');
  assert.equal(evaluate('JSON.stringify(uniformImages.map(item=>item.metric))'),metricBeforeColor);assert.equal(evaluate('uniform.id+":"+rowProfile.id'),idsBeforeColor);
  get('uniformColorToggle').onclick();await settle();assert.equal(get('uniformColorLegend').hidden,true);assert.equal(get('uniformColorToggle').textContent,'彩图显示');
  const priorWrites=writtenImages.length;get('uniformColorToggle').onclick();get('uniformColorToggle').onclick();await settle();assert.equal(writtenImages.length,priorWrites,'Late color results must not overwrite the original preview');
  evaluate('uniform.roi={x0:1,y0:0,x1:2,y1:1};requestUniformAnalysis();setProfileRows(1,1);');await settle();
  near(evaluate('uniformImages[0].metric.mean'),3.5);near(evaluate('uniformImages[1].metric.mean'),7);
  near(evaluate('uniformImages[0].metric.rsd'),evaluate('uniformImages[1].metric.rsd'));
  assert.deepEqual(Array.from(evaluate('uniformImages[0].profile.means')),[3,4,5]);assert.deepEqual(Array.from(evaluate('uniformImages[1].profile.means')),[6,8,10]);
  const check=get('uniformImageList').children[0].children[0];check.checked=false;check.onchange();
  assert.equal(evaluate('profileSeries().length'),1);assert.equal(evaluate('profileSeries()[0].name'),'B.tif');assert.equal(get('compareMetricRows').children.length,2);
  get('uniformColorToggle').onclick();await settle();await get('uniformImageList').children[1].children[2].onclick();await settle();
  assert.equal(get('uniformColorLegend').hidden,false);assert.equal(get('uniformColorMin').textContent,'2');assert.equal(get('uniformColorMax').textContent,'10');
  assert.equal(evaluate('activeUniformImage.file.name'),'B.tif');assert.equal(evaluate('JSON.stringify(uniform.roi)'),'{"x0":1,"y0":0,"x1":2,"y1":1}');assert.equal(evaluate('rowProfile.start+":"+rowProfile.end'),'1:1');
  await context.addUniformImages([{name:'wrong-size.tif',w:2,h:2,values:[1,2,3,4]},a]);await settle();assert.equal(evaluate('uniformImages.length'),2);assert.ok(get('uniformImportStatus').textContent.includes('不一致'));
  await context.addUniformImages([{name:'C.tif',w:3,h:2,values:[3,6,9,9,12,15]}]);await settle();assert.equal(evaluate('uniformImages.length'),3);near(evaluate('uniformImages[2].metric.mean'),10.5);assert.deepEqual(Array.from(evaluate('uniformImages[2].profile.means')),[9,12,15]);
  assert.equal(evaluate('JSON.stringify(uniform.roi)'),'{"x0":1,"y0":0,"x1":2,"y1":1}');assert.equal(get('compareMetricRows').children.length,3);
  // Check the complete worker-to-card and worker-to-table percentage paths.
  await context.addUniformImages([{name:'percent-check.tif',w:3,h:2,values:[95,105,95,105,95,105]}]);await settle();
  evaluate('fullUniformRegion();');await settle();
  near(evaluate('uniformImages[3].metric.mean'),100);near(evaluate('uniformImages[3].metric.std'),5);
  near(evaluate('uniformImages[3].metric.rsd'),.05);near(evaluate('uniformImages[3].metric.uniformity'),.95);
  assert.equal(get('compareMetricRows').children[3].children[1].textContent,'95%');assert.equal(get('compareMetricRows').children[3].children[2].textContent,'5%');
  await get('uniformImageList').children[3].children[2].onclick();await settle();
  assert.equal(get('uniformU').textContent,'95%');assert.equal(get('uniformRsd').textContent,'5%');
  await context.addUniformImages([{name:'near-zero-mean.tif',w:3,h:2,values:[-.999,1.001,-.999,1.001,-.999,1.001]}]);await settle();
  const large=evaluate('uniformImages[4].metric');near(large.mean,.001);near(large.std,1);
  assert.ok(Math.abs(large.rsd-1000)<1e-8);assert.ok(Math.abs(large.uniformity+999)<1e-8);
  assert.ok(Math.abs(parseFloat(get('compareMetricRows').children[4].children[2].textContent)-100000)<1e-5);
  evaluate('uniform.roi={x0:1,y0:0,x1:2,y1:1};requestUniformAnalysis();setProfileRows(1,1);');await settle();
  const savedRoi=evaluate('JSON.stringify(uniform.roi)'),savedReference=evaluate('activeUniformImage.file.name');
  const removedWorker=evaluate('uniformImages[0].worker'),lateReply=removedWorker.onmessage;
  await get('uniformImageList').children[0].children[3].onclick();await settle();
  assert.equal(evaluate('uniformImages.length'),4);assert.equal(removedWorker.stopped,true);assert.equal(evaluate('activeUniformImage.file.name'),savedReference);
  assert.ok(!get('compareMetricRows').children.some(row=>row.children[0].textContent==='A.tif'));
  assert.ok(!Array.from(evaluate('profileSeries()')).some(line=>line.name==='A.tif'));
  lateReply({data:{type:'ready'}});assert.equal(evaluate('uniformImages.length'),4);
  const reference=evaluate('activeUniformImage');await context.removeUniformImage(reference);await settle();
  assert.equal(evaluate('uniformImages.length'),3);assert.notEqual(evaluate('activeUniformImage.file.name'),savedReference);
  assert.equal(evaluate('JSON.stringify(uniform.roi)'),savedRoi);assert.equal(evaluate('rowProfile.start+":"+rowProfile.end'),'1:1');
  await context.addUniformImages([a]);await settle();assert.equal(evaluate('uniformImages.length'),4);
  const colors=Array.from(evaluate('uniformImages.map(item=>item.color)'));assert.equal(new Set(colors).size,colors.length);
  while(evaluate('uniformImages.length')){await context.removeUniformImage(evaluate('uniformImages[0]'));await settle();}
  assert.equal(evaluate('activeUniformImage'),null);assert.equal(evaluate('uniform.ready'),false);assert.equal(evaluate('profileSeries().length'),0);
  assert.equal(get('uniformCanvas').hidden,true);assert.equal(get('rowProfileCanvas').hidden,true);assert.equal(get('uniformFields').disabled,true);assert.equal(get('compareMetricRows').children.length,0);assert.equal(get('uniformImageCount').textContent,'0 张');
  await context.addUniformImages([{name:'new-size.tif',w:2,h:1,values:[.5,1.5]}]);await settle();assert.equal(evaluate('uniformImages.length'),1);assert.equal(evaluate('uniform.width'),2);assert.equal(evaluate('uniformImages[0].metric.n'),2);near(evaluate('uniformImages[0].metric.uniformity'),.5);
  console.log('PASS: delete inactive/active/last image, terminate workers, suppress late replies, preserve selections, remove curve/table entries, re-add deleted files and start a different-size batch.');
  console.log('PASS: pseudocolor toggle/restoration, unchanged metric data and calculation IDs, stale preview suppression and color mode across reference images.');
  console.log('PASS: mean=100, SD=5 renders RSD=5% and U=95% in both card and table; mean=0.001, SD=1 correctly yields RSD about 100000%.');
  console.log('PASS: plus-button append, multi-image worker results, shared ROI/rows, colored series selection, metric table, reference switching, dimension rejection and preserved selections.');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
