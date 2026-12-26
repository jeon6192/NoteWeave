import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync,inflateSync} from 'node:zlib';
import {encodeClipboardPng,safeReaderPngDataUri,MAX_CLIPBOARD_PNG_BYTES} from './clipboard-image.ts';
const signature=Buffer.from([137,80,78,71,13,10,26,10]);
// 제품 CRC table을 재사용하지 않는 독립 bit-loop fixture 생성기야.
function crc(bytes:Uint8Array){let value=0xffffffff;for(const b of bytes){value^=b;for(let n=0;n<8;n++)value=(value>>>1)^((value&1)?0xedb88320:0);}return(value^0xffffffff)>>>0;}
function chunk(type:string,data:Uint8Array=Buffer.alloc(0)){const header=Buffer.alloc(8);header.writeUInt32BE(data.length);header.write(type,4,'ascii');const payload=Buffer.concat([Buffer.from(type,'ascii'),data]);const tail=Buffer.alloc(4);tail.writeUInt32BE(crc(payload));return Buffer.concat([header,data,tail]);}
function header(width=1,height=1,depth=8,color=6,compression=0,filter=0,interlace=0){const h=Buffer.alloc(13);h.writeUInt32BE(width,0);h.writeUInt32BE(height,4);h.set([depth,color,compression,filter,interlace],8);return chunk('IHDR',h);}
const raw=Buffer.from([0,10,20,30,255]),imageData=deflateSync(raw),end=chunk('IEND');
const png=(parts:Uint8Array[]=[header(),chunk('IDAT',imageData),end])=>Buffer.concat([signature,...parts]);
const uri=(bytes:Uint8Array)=>'data:image/png;base64,'+Buffer.from(bytes).toString('base64');
const rejects=(bytes:Uint8Array,pattern?:RegExp)=>{assert.throws(()=>encodeClipboardPng(bytes),pattern);assert.equal(safeReaderPngDataUri(uri(bytes)),false);};
test('직접 생성한 정상PNG·palette/tRNS·분할IDAT를 byte 그대로 왕복해',()=>{
 assert.equal(end.toString('hex'),'0000000049454e44ae426082');assert.deepEqual(inflateSync(imageData),raw);
 const image=png(),before=Buffer.from(image),result=encodeClipboardPng(image);assert.equal(result.width,1);assert.equal(result.height,1);assert.equal(result.dataUri,uri(image));assert.equal(result.markdown,`![붙여넣은 이미지](${result.dataUri})`);assert.deepEqual(Buffer.from(result.dataUri.split(',')[1],'base64'),before);assert.deepEqual(image,before);assert.equal(safeReaderPngDataUri(result.dataUri),true);
 const backing=Buffer.concat([Buffer.from([99]),image,Buffer.from([88])]);assert.equal(encodeClipboardPng(backing.subarray(1,-1)).dataUri,result.dataUri);
 const split=png([header(),chunk('IDAT',imageData.subarray(0,1)),chunk('IDAT'),chunk('IDAT',imageData.subarray(1)),end]);assert.equal(safeReaderPngDataUri(encodeClipboardPng(split).dataUri),true);
 const palette=png([header(1,1,1,3),chunk('PLTE',Buffer.from([10,20,30])),chunk('tRNS',Buffer.from([128])),chunk('IDAT',deflateSync(Buffer.from([0,0]))),end]);assert.deepEqual(Buffer.from(encodeClipboardPng(palette).dataUri.split(',')[1],'base64'),palette);
});
test('IHDR 차원/pixel bomb·색심도/압축/필터/인터레이스 오류를 거부해',()=>{
 for(const h of [header(0),header(1,0),header(4097),header(1,4097),header(4096,1025),header(0xffffffff),header(1,1,1,6),header(1,1,8,1),header(1,1,8,6,1),header(1,1,8,6,0,1),header(1,1,8,6,0,0,2)])rejects(png([h,chunk('IDAT',imageData),end]));
 // 실제 4Mi pixel/4096 폭 경계의 합성 transparent RGBA PNG야.
 const width=4096,height=1024,raw=Buffer.alloc(height*(width*4+1));const limit=png([header(width,height),chunk('IDAT',deflateSync(raw)),end]);assert.ok(limit.length<MAX_CLIPBOARD_PNG_BYTES);assert.equal(encodeClipboardPng(limit).width,width);
});
test('CRC·길이·signature·IHDR/IDAT/IEND 순서와 끝의 불명 bytes를 거부해',()=>{
 const broken=png();broken[29]^=1;rejects(broken,/CRC/);
 const tooLong=png();tooLong.writeUInt32BE(0x7fffffff,8);rejects(tooLong,/길이/);
 rejects(png().subarray(0,-1));rejects(Buffer.concat([png(),Buffer.from([0])]));rejects(png([chunk('IDAT',imageData),header(),end]));rejects(png([header(),header(),chunk('IDAT',imageData),end]));rejects(png([header(),end]));rejects(png([header(),chunk('IDAT'),end]));rejects(png([header(),chunk('IDAT',imageData)]));rejects(png([header(),chunk('IDAT',imageData),chunk('IEND',Buffer.from([0]))]));
 rejects(png([header(1,1,8,2),chunk('IDAT',imageData.subarray(0,2)),chunk('tRNS',Buffer.alloc(6)),chunk('IDAT',imageData.subarray(2)),end]));
});
test('PLTE/tRNS의 존재·순서·중복·길이/색형식 제약을 검사해',()=>{
 const indexed=header(1,1,1,3),palette=chunk('PLTE',Buffer.from([1,2,3]));
 rejects(png([indexed,chunk('IDAT',imageData),end]));rejects(png([indexed,chunk('PLTE',Buffer.alloc(4)),chunk('IDAT',imageData),end]));rejects(png([indexed,chunk('PLTE',Buffer.alloc(9)),chunk('IDAT',imageData),end]));rejects(png([indexed,palette,palette,chunk('IDAT',imageData),end]));rejects(png([indexed,palette,chunk('tRNS',Buffer.from([0,0])),chunk('IDAT',imageData),end]));rejects(png([header(),chunk('tRNS',Buffer.from([0])),chunk('IDAT',imageData),end]));rejects(png([header(1,1,1,0),chunk('tRNS',Buffer.from([0,2])),chunk('IDAT',imageData),end]));
});
test('APNG·압축/확장 metadata·알 수 없는 chunk를 삭제/재인코딩 없이 거부해',()=>{
 for(const type of ['acTL','fcTL','fdAT'])rejects(png([header(),chunk(type,Buffer.alloc(8)),chunk('IDAT',imageData),end]),/APNG/);
 for(const type of ['iCCP','zTXt','iTXt','eXIf','tEXt','CDEF']){const bytes=png([header(),chunk(type,Buffer.from([0])),chunk('IDAT',imageData),end]),before=Buffer.from(bytes);rejects(bytes,/미지원/);assert.deepEqual(bytes,before);}
});
test('1024 chunk/256KiB 한도와 빈/가짜PNG·MIME 속임을 거부해',async()=>{
 const exact=png([header(),chunk('IDAT',imageData),...Array.from({length:1021},()=>chunk('IDAT')),end]);assert.equal(safeReaderPngDataUri(encodeClipboardPng(exact).dataUri),true);rejects(png([header(),chunk('IDAT',imageData),...Array.from({length:1022},()=>chunk('IDAT')),end]),/1024/);rejects(new Uint8Array(MAX_CLIPBOARD_PNG_BYTES+1),/256/);rejects(new Uint8Array());
 for(const bytes of [Buffer.from('<svg onload=alert(1)></svg>'),Buffer.from([255,216,255,224,0,0,0,0])]){const fake=new Blob([bytes],{type:'image/png'});assert.equal(fake.type,'image/png');rejects(new Uint8Array(await fake.arrayBuffer()),/PNG|signature/);}
});
test('Reader는 유한 canonical base64 PNG만 허용하고 URL·SVG·공백·pad bit를 거부해',()=>{
 const value=uri(png());assert.equal(safeReaderPngDataUri(value),true);
 for(const v of ['', 'https://example.invalid/a.png','file:///synthetic/a.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/jpeg;base64,/9j/','DATA:image/png;base64,'+value.split(',')[1],value+'\n',value+'x',' '+value,value.replace(';base64',';charset=utf-8;base64'),value.replace(',',' ,'),'data:image/png;base64,'+'A'.repeat(Math.ceil(MAX_CLIPBOARD_PNG_BYTES/3)*4+4)])assert.equal(safeReaderPngDataUri(v),false);
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',payload=value.split(',')[1];assert.ok(payload.endsWith('='));const at=payload.endsWith('==')?payload.length-3:payload.length-2;const changed=payload.slice(0,at)+alphabet[alphabet.indexOf(payload[at])|1]+payload.slice(at+1);assert.deepEqual(Buffer.from(changed,'base64'),png());assert.equal(safeReaderPngDataUri('data:image/png;base64,'+changed),false);
});
test('구조/CRC 검사는 IDAT 의미 해독/시각 성공을 보장하지 않아',()=>{
 for(const compressed of [Buffer.from([0,0,0,0,0,0,0,0]),Buffer.from([0x78,0x20,0,0,0,0,0,0])])rejects(png([header(),chunk('IDAT',compressed),end]),/zlib/);
 const malformed=Buffer.from([0x78,0x9c,0xff,0xff,0xff,0xff,0,0]);assert.throws(()=>inflateSync(malformed));const structural=png([header(),chunk('IDAT',malformed),end]);
 // 허용 구조라도 Reader 실제 decode 실패 안내/본문 보존은 caller 책임이야.
 assert.equal(safeReaderPngDataUri(encodeClipboardPng(structural).dataUri),true);
});
const gamma=Buffer.alloc(4);gamma.writeUInt32BE(45455);
const chromaticity=Buffer.alloc(32);[31270,32900,64000,33000,30000,60000,15000,6000].forEach((v,i)=>chromaticity.writeUInt32BE(v,i*4));
const density=Buffer.alloc(9);density.writeUInt32BE(2835,0);density.writeUInt32BE(2835,4);density[8]=1;
const metadata=[['sRGB',Buffer.from([0])],['gAMA',gamma],['cHRM',chromaticity],['pHYs',density]]as const;
test('허용 비압축metadata sRGB/gAMA/cHRM/pHYs를 그대로 보존해',()=>{
 const bytes=png([header(),...metadata.map(([t,d])=>chunk(t,d)),chunk('IDAT',imageData),end]),result=encodeClipboardPng(bytes);assert.equal(result.dataUri,uri(bytes));assert.equal(safeReaderPngDataUri(result.dataUri),true);assert.deepEqual(Buffer.from(result.dataUri.split(',')[1],'base64'),bytes);
 const p=chunk('PLTE',Buffer.from([10,20,30]));assert.equal(safeReaderPngDataUri(uri(png([header(1,1,1,3),...metadata.slice(0,3).map(([t,d])=>chunk(t,d)),p,chunk('pHYs',density),chunk('IDAT',deflateSync(Buffer.from([0,0]))),end]))),true);
});
test('허용metadata의 길이/값/중복/PLTE·IDAT 전 순서/CRC를 검사해',()=>{
 for(const[type,data]of metadata){rejects(png([header(),chunk(type,data.subarray(0,-1)),chunk('IDAT',imageData),end]));rejects(png([header(),chunk(type,Buffer.concat([data,Buffer.from([0])])),chunk('IDAT',imageData),end]));rejects(png([header(),chunk(type,data),chunk(type,data),chunk('IDAT',imageData),end]));rejects(png([header(),chunk('IDAT',imageData),chunk(type,data),end]));
  const broken=chunk(type,data);broken[8]^=1;rejects(png([header(),broken,chunk('IDAT',imageData),end]),/CRC/);
  if(type!=='pHYs')rejects(png([header(1,1,1,3),chunk('PLTE',Buffer.from([1,2,3])),chunk(type,data),chunk('IDAT',imageData),end]));
 }
 rejects(png([header(),chunk('sRGB',Buffer.from([4])),chunk('IDAT',imageData),end]));rejects(png([header(),chunk('gAMA',Buffer.alloc(4)),chunk('IDAT',imageData),end]));const wrongUnit=Buffer.from(density);wrongUnit[8]=2;rejects(png([header(),chunk('pHYs',wrongUnit),chunk('IDAT',imageData),end]));
});
