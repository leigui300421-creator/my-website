const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'..','pixel-brightness-filter.html'),'utf8');
const source=html.match(/<script id="uniformWorkerSource"[^>]*>([\s\S]*?)<\/script>/)[1];
let result;const context={self:{postMessage:m=>{result=m;}}};vm.createContext(context);vm.runInContext(source,context);
const stops=[[0,0,255],[255,0,0]];
function preview(data){const buffer=Float64Array.from(data).buffer;context.self.onmessage({data:{type:'load',width:data.length,height:1,buffer}});context.self.onmessage({data:{type:'preview',id:19,stops}});assert.equal(result.type,'preview');assert.equal(result.id,19);return {...result,pixels:Array.from(new Uint8ClampedArray(result.buffer))};}
let r=preview([-2,-1,0,1,2]);assert.deepEqual(r.pixels,[0,0,255,255,64,0,191,255,128,0,127,255,191,0,64,255,255,0,0,255]);assert.equal(r.min,-2);assert.equal(r.max,2);
r=preview([NaN,Infinity,-Infinity,10,20]);assert.deepEqual(r.pixels.slice(0,12),[0,0,0,255,0,0,0,255,0,0,0,255]);assert.equal(r.valid,2);
r=preview([7,7]);assert.deepEqual(r.pixels,[128,0,127,255,128,0,127,255]);
r=preview([NaN,Infinity]);assert.equal(r.valid,0);assert.equal(r.min,null);assert.equal(r.max,null);assert.deepEqual(r.pixels,[0,0,0,255,0,0,0,255]);
r=preview([1000,1001,65535]);assert.deepEqual(r.pixels.slice(0,4),[0,0,255,255]);assert.deepEqual(r.pixels.slice(-4),[255,0,0,255]);assert.equal(r.max,65535);
r=preview([.10001,.10002,.10003]);assert.equal(r.min,.10001);assert.equal(r.max,.10003);assert.deepEqual(r.pixels.slice(0,4),[0,0,255,255]);assert.deepEqual(r.pixels.slice(-4),[255,0,0,255]);
r=preview([-1e308,0,1e308]);assert.deepEqual(r.pixels,[0,0,255,255,128,0,127,255,255,0,0,255]);
preview([95,105,95,105]);
const analyze=()=>{context.self.onmessage({data:{type:'analyze',id:20,roi:{x0:0,y0:0,x1:3,y1:0}}});return JSON.stringify(result);};
const profile=()=>{context.self.onmessage({data:{type:'profile',id:21,start:0,end:0}});return Array.from(new Float64Array(result.buffer));};
const before=analyze(),line=profile();context.self.onmessage({data:{type:'preview',id:22,stops}});assert.equal(analyze(),before);assert.deepEqual(profile(),line);
console.log('PASS: signed/float/high-bit pseudocolor, invalid pixels, constant images, extreme range, and unchanged raw metrics/profile after coloring.');
