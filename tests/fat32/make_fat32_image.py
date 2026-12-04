# Builds a disposable FAT32 test image the way an OS driver lays files out, then "deletes" some
# (first byte 0xE5 on 8.3 + LFN entries, FAT chain zeroed) - the documented FAT delete behaviour.
import struct, subprocess, hashlib, os, json, random
IMG='disk-fat32-names.img'
subprocess.run(['rm','-f',IMG]); subprocess.run(['mkfs.vfat','-F','32','-n','TESTNAMES','-C',IMG,'65536'],check=True,capture_output=True)
f=open(IMG,'r+b'); b=f.read(512)
bps,spc,rsv,nf=struct.unpack('<HBHB',b[11:17]); fatsz=struct.unpack('<I',b[36:40])[0]; root=struct.unpack('<I',b[44:48])[0]
fat0=rsv*bps; data=(rsv+nf*fatsz)*bps; cs=bps*spc
nextc=[3]  # root=2
def setfat(c,v):
    for k in range(nf): f.seek(fat0+k*fatsz*bps+c*4); f.write(struct.pack('<I',v))
setfat(root,0x0fffffff)
def clus_off(c): return data+(c-2)*cs
def alloc(n):
    s=nextc[0]; nextc[0]+=n
    for i in range(n): setfat(s+i, s+i+1 if i<n-1 else 0x0fffffff)
    return s
def write_data(content):
    n=max(1,-(-len(content)//cs)); s=alloc(n); f.seek(clus_off(s)); f.write(content); return s,n
def csum(n11):
    s=0
    for c in n11: s=(((s&1)<<7)|(s>>1))+c&0xff
    return s
def lfn_entries(long,n11):
    ch=[ord(c) for c in long]+[0]; 
    while len(ch)%13: ch.append(0xffff)
    parts=[ch[i:i+13] for i in range(0,len(ch),13)]; out=[]
    for i,p in reversed(list(enumerate(parts))):
        seq=i+1|(0x40 if i==len(parts)-1 else 0)
        e=struct.pack('<B5HBBB6HH2H',seq,*p[0:5],0x0f,0,csum(n11),*p[5:11],0,*p[11:13]); out.append(e)
    return out
def dirent(n11,attr,clus,size):
    return struct.pack('<11sBBBHHHHHHHI',n11,attr,0,0,0x6000,0x5d84,0x5d84,clus>>16,0x6000,0x5d84,clus&0xffff,size)
class Dir:
    def __init__(s,clus,sub=False):
        s.clus=clus; s.ents=[dirent(b'.          ',0x10,clus,0),dirent(b'..         ',0x10,0,0)] if sub else []
    def add(s,long,n11,attr,clus,size): s.ents+= lfn_entries(long,n11)+[dirent(n11,attr,clus,size)]
    def flush(s):
        f.seek(clus_off(s.clus)); f.write(b''.join(s.ents))
def delete(d,idx_from,count):
    for i in range(idx_from,idx_from+count):
        e=bytearray(d.ents[i]); e[0]=0xe5; d.ents[i]=bytes(e)
random.seed(7)
def rnd(n): return bytes(random.getrandbits(8) for _ in range(n))
jpg=b'\xff\xd8\xff\xe0'+rnd(20000)+b'\xff\xd9'
doc=('تقرير المبيعات\n'*500).encode()
pdf=b'%PDF-1.4\n'+rnd(9000)+b'\n%%EOF\n'
rootd=Dir(root); photos=Dir(alloc(1),True); old=Dir(alloc(1),True)
manifest=[]
def put(d,path,long,n11,content,delete_it=False,overwrite=False):
    s,n=write_data(content)
    start=len(d.ents); d.add(long,n11,0x20,s,len(content))
    cnt=len(d.ents)-start
    if delete_it:
        delete(d,start,cnt)
        for i in range(n): setfat(s+i,0)
    manifest.append(dict(path=path,sha=hashlib.sha256(content).hexdigest(),size=len(content),deleted=delete_it,overwritten=overwrite,clus=s,n=n))
    return s,n
put(rootd,'/readme.txt','readme.txt',b'README   TXT',b'live file\n')
put(rootd,'/ملف مهم.pdf','ملف مهم.pdf',b'MLFMHM~1PDF',pdf,True)
rootd.add('Photos',b'PHOTOS     ',0x10,photos.clus,0)
photos.add('Holiday photo 2024.jpg',b'HOLIDA~1JPG',0x20,0,0) if False else None
put(photos,'/Photos/Holiday photo 2024.jpg','Holiday photo 2024.jpg',b'HOLIDA~1JPG',jpg,True)
put(photos,'/Photos/kept.jpg','kept.jpg',b'KEPT    JPG',jpg[:5000]+b'\xff\xd9')
put(photos,'/Photos/wedding_report_final_version.docx','wedding_report_final_version.docx',b'WEDDIN~1DOC',doc,True)
# deleted folder with a file
rootd.add('OldWork',b'OLDWORK    ',0x10,old.clus,0)
put(old,'/OldWork/budget 2023.csv','budget 2023.csv',b'BUDGET~1CSV',b'a,b,c\n1,2,3\n'*300,True)
# a deleted file whose clusters get reused by a later live file => must be flagged overwritten
s,n=put(photos,'/Photos/lost-overwritten.bin','lost-overwritten.bin',b'LOST-O~1BIN',rnd(9000),True,True)
for i in range(n): setfat(s+i,0x0fffffff)  # cluster reused by someone else
# mark folder OldWork deleted too
delete(rootd,len(rootd.ents)-2,2) if False else None
# delete the folder entry itself (LFN + 8.3 are the last 2 entries added for OldWork)
idx=[i for i,e in enumerate(rootd.ents) if e[:11]==b'OLDWORK    '][0]
delete(rootd,idx-1,2)
rootd.flush(); photos.flush(); old.flush(); f.close()
json.dump(manifest,open('manifest.json','w'),indent=1,ensure_ascii=False)
print(len(manifest),'files')
