// "npm run icon": draws the app icon at every size with the installed Edge and packs them into assets/icon.ico.
// assets/icon.svg is docs/design/icon.svg; assets/icon-small.svg is its form for 16 to 24px, drawn on the 16px grid so the edges stay sharp.
// "npm run icon -- mac" draws only the mac pictures from the same two files: the app icon and the menu bar's template.
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
type Picture={size:number}&({png:Buffer;rgba?:never}|{rgba:Buffer;png?:never});
const SIZES=[16,20,24,32,40,48,64,128,256];

// Windows reads a bitmap for the small sizes (bottom-up BGRA, then an empty mask) and takes the 256px one as PNG.
function bitmap(size:number,rgba:Buffer){
 const header=Buffer.alloc(40),pixels=Buffer.alloc(size*size*4),mask=Buffer.alloc(((size+31)>>5)*4*size);
 header.writeUInt32LE(40,0);header.writeInt32LE(size,4);header.writeInt32LE(size*2,8);header.writeUInt16LE(1,12);header.writeUInt16LE(32,14);header.writeUInt32LE(pixels.length+mask.length,20);
 for(let y=0;y<size;y++)for(let x=0;x<size;x++){const from=(y*size+x)*4,to=((size-1-y)*size+x)*4;pixels[to]=rgba[from+2]!;pixels[to+1]=rgba[from+1]!;pixels[to+2]=rgba[from]!;pixels[to+3]=rgba[from+3]!;}
 return Buffer.concat([header,pixels,mask]);
}
export function packIco(pictures:Picture[]):Buffer{
 const data=pictures.map(p=>p.png??bitmap(p.size,p.rgba)),directory=Buffer.alloc(6+16*pictures.length);
 directory.writeUInt16LE(1,2);directory.writeUInt16LE(pictures.length,4);
 let offset=directory.length;
 pictures.forEach(({size},i)=>{const at=6+16*i;directory.writeUInt8(size%256,at);directory.writeUInt8(size%256,at+1);directory.writeUInt16LE(1,at+4);directory.writeUInt16LE(32,at+6);
  directory.writeUInt32LE(data[i]!.length,at+8);directory.writeUInt32LE(offset,at+12);offset+=data[i]!.length;});
 return Buffer.concat([directory,...data]);
}
// A mac app icon leaves a margin around its shape, as the other icons in the Dock do.
export const macIconSvg=(full:string)=>`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">${full.trim().replace('<svg ','<svg x="100" y="100" width="824" height="824" ')}</svg>`;
// A menu bar template is drawn by its shape alone, and macOS colours it: no background square, everything one colour.
export const trayTemplateSvg=(small:string,size:number)=>small.replace(/<!--[\s\S]*?-->|<rect[^>]*\/>/g,'').replace(/fill="#[0-9a-f]+"/gi,'fill="#000"')
 .replace('viewBox="0 0 64 64"',`width="${size}" height="${size}" viewBox="8 8 48 48"`);
// Draws an svg with the installed Edge. Script text: a bundled function could bring helpers the page does not have.
const drawing=(svg:string,size:number)=>`(async()=>{const image=new Image();image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(${JSON.stringify(svg)});await image.decode();
    const canvas=document.createElement('canvas');canvas.width=canvas.height=${size};const paper=canvas.getContext('2d');paper.drawImage(image,0,0,${size},${size});
    return {png:canvas.toDataURL('image/png').split(',')[1],rgba:Array.from(paper.getImageData(0,0,${size},${size}).data)};})()`;
async function main(){
 const [full,small]=await Promise.all(['icon.svg','icon-small.svg'].map(name=>readFile(new URL('assets/'+name,import.meta.url),'utf8')));
 const browser=await chromium.launch({channel:'msedge'});
 try{
  const page=await browser.newPage(),pictures:Picture[]=[];
  const draw=(svg:string,size:number)=>page.evaluate<{png:string;rgba:number[]}>(drawing(svg,size));
  if(process.argv.includes('mac')){
   for(const [name,svg,size] of [['icon-mac.png',macIconSvg(full!),1024],['trayTemplate.png',trayTemplateSvg(small!,16),16],['trayTemplate@2x.png',trayTemplateSvg(small!,32),32]] as const)
    await writeFile(new URL('assets/'+name,import.meta.url),Buffer.from((await draw(svg,size)).png,'base64'));
   return;
  }
  for(const size of SIZES){
   const drawn=(size<=24?small!:full!).replace('<svg ',`<svg width="${size}" height="${size}" `);
   const made=await draw(drawn,size);
   pictures.push(size===256?{size,png:Buffer.from(made.png,'base64')}:{size,rgba:Buffer.from(made.rgba)});
  }
  await writeFile(new URL('assets/icon.ico',import.meta.url),packIco(pictures));
 }finally{await browser.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
