# Builds a minimal exFAT image from the public exFAT layout, to test our scanner.
import struct, random, hashlib, json
IMG='disk-exfat.img'; BPS=512; SPCS=3; CS=BPS<<SPCS; NCL=4000; FATOFF=24; HEAP=64
img=bytearray((HEAP+NCL*8)*BPS); random.seed(5)
def rnd(n): return bytes(random.getrandbits(8) for _ in range(n))
b=bytearray(512); b[0:3]=b'\xeb\x76\x90'; b[3:11]=b'EXFAT   '
struct.pack_into('<QQIIIIIIHBB',b,64,0,len(img)//BPS,FATOFF,8,HEAP,NCL,4,0,0x100,9,3)  # ...
struct.pack_into('<I',b,80,FATOFF); struct.pack_into('<I',b,84,8); struct.pack_into('<I',b,88,HEAP); struct.pack_into('<I',b,92,NCL); struct.pack_into('<I',b,96,4)
b[108]=9; b[109]=3; b[510:512]=b'\x55\xaa'; img[0:512]=b
nxt=[5]; used=set([2,3,4]); man=[]  # 2=bitmap, 3=upcase, 4=root
def alloc(n): s=nxt[0]; nxt[0]+=n; return s
def put(c,data): img[HEAP*BPS+(c-2)*CS:HEAP*BPS+(c-2)*CS+len(data)]=data
def entry_set(name,attr,first,size,deleted,flags=3):
    nm=name.encode('utf-16le'); nn=-(-len(name)//15)
    e=bytearray(32); e[0]=0x05 if deleted else 0x85; e[1]=1+nn; struct.pack_into('<H',e,4,attr); struct.pack_into('<I',e,12,(46<<25)|(6<<21)|(15<<16)|(10<<11))
    s=bytearray(32); s[0]=0x40 if deleted else 0xc0; s[1]=flags; s[3]=len(name); struct.pack_into('<I',s,20,first); struct.pack_into('<Q',s,8,size); struct.pack_into('<Q',s,24,size)
    out=bytes(e)+bytes(s)
    for k in range(nn):
        c=bytearray(32); c[0]=0x41 if deleted else 0xc1; part=nm[k*30:(k+1)*30]; c[2:2+len(part)]=part; out+=bytes(c)
    return out
root=bytearray(); sub=bytearray(); subc=alloc(1); used.add(subc)
def addfile(buf,path,name,data,deleted,overwrite=False):
    n=-(-len(data)//CS); c=alloc(n); put(c,data)
    if (not deleted) or overwrite:
        for k in range(n): used.add(c+k)
    buf+=entry_set(name,0x20,c,len(data),deleted); man.append(dict(path=path,sha=hashlib.sha256(data).hexdigest(),size=len(data),deleted=deleted,overwritten=overwrite))
bm=bytearray(); bm_e=bytearray(32); bm_e[0]=0x81; struct.pack_into('<I',bm_e,20,2); struct.pack_into('<Q',bm_e,24,(NCL+7)//8); root+=bm_e
root+=entry_set('Camera',0x10,subc,CS,False)
addfile(root,'/summary.txt','summary.txt',b'live\n'*10,False)
addfile(root,'/ملف.docx','ملف.docx',rnd(25000),True)
addfile(sub,'/Camera/IMG_2024_long_file_name_for_testing.jpg','IMG_2024_long_file_name_for_testing.jpg',b'\xff\xd8\xff'+rnd(70000)+b'\xff\xd9',True)
addfile(sub,'/Camera/lost.bin','lost.bin',rnd(9000),True,overwrite=True)
put(4,bytes(root)); put(subc,bytes(sub))
bmp=bytearray((NCL+7)//8)
for c in used: bmp[(c-2)>>3]|=1<<((c-2)&7)
put(2,bytes(bmp))
open(IMG,'wb').write(img); json.dump(man,open('manifest.json','w'),indent=1,ensure_ascii=False)
