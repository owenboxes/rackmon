import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {packIco} from '../icon.js';

// The entries of an .ico: size (0 means 256) and the bytes of its picture.
function entries(file:Buffer){
 assert.deepEqual([file.readUInt16LE(0),file.readUInt16LE(2)],[0,1],'an icon file');
 return Array.from({length:file.readUInt16LE(4)},(_,i)=>{const at=6+i*16,offset=file.readUInt32LE(at+12),length=file.readUInt32LE(at+8);
  assert.ok(offset+length<=file.length);return {size:file.readUInt8(at)||256,data:file.subarray(offset,offset+length)};});
}
test('packing keeps each picture: bitmaps for the small sizes, the large one as it is',()=>{
 const png=Buffer.from('89504e470d0a1a0a','hex'),rgba=Buffer.alloc(16*16*4);rgba.set([10,20,30,40],0);
 const [small,large]=entries(packIco([{size:16,rgba},{size:256,png}]));
 assert.equal(small!.size,16);assert.equal(small!.data.readUInt32LE(0),40);assert.equal(small!.data.readInt32LE(8),32,'picture and mask');
 assert.deepEqual([...small!.data.subarray(40+15*16*4,40+15*16*4+4)],[30,20,10,40],'bottom-up, blue first');
 assert.equal(small!.data.length,40+16*16*4+16*4);
 assert.equal(large!.size,256);assert.deepEqual(large!.data,png);
});
test('the committed icon has every size from 16 to 256',async()=>{
 const found=entries(await readFile('assets/icon.ico'));
 assert.deepEqual(found.map(e=>e.size),[16,20,24,32,40,48,64,128,256]);
 assert.equal(found.at(-1)!.data.subarray(1,4).toString(),'PNG');
});
test('the source is the chosen design: one lit cell, no lines, and rack cells on the 16px grid for 16 to 24px',async()=>{
 const [full,small,design]=await Promise.all(['assets/icon.svg','assets/icon-small.svg','../docs/design/icon.svg'].map(file=>readFile(file,'utf8')));
 assert.equal(full!.trim(),design!.trim());
 for(const svg of [full!,small!]){
  assert.equal(svg.match(/#19d3ee/gi)?.length,1,'one lit cell');
  assert.doesNotMatch(svg,/stroke/);
 }
 // The closed rectangles of the rack; the R beside them has its own curves.
 const cells=[...small!.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)h-\d+z/g)];
 assert.equal(cells.length,3);
 for(const cell of cells)assert.ok(cell.slice(1).every(n=>Number(n)%4===0),cell[0]);
});
test('the committed icon is drawn from this picture: the middle cell of the 32px bitmap is lit',async()=>{
 const {data}=entries(await readFile('assets/icon.ico')).find(e=>e.size===32)!;
 // (19,32) of the 64 units is pixel (9,16); rows are stored bottom-up, blue first.
 const at=40+((31-16)*32+9)*4,lit=[0xee,0xd3,0x19,0xff];
 assert.ok(lit.every((value,i)=>Math.abs(data[at+i]!-value)<=4),String([...data.subarray(at,at+4)]));
});
