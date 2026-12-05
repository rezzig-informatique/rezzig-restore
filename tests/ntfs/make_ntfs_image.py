# Builds a minimal NTFS image from the public NTFS layout (boot sector, MFT with fixups,
# $FILE_NAME/$DATA attributes, run lists, $Bitmap). Used only to test our scanner.
import struct, random, hashlib, json
IMG='disk-ntfs.img'; BPS=512; SPC=8; CS=BPS*SPC; REC=1024; NREC=40; MFT_LCN=4; BM_LCN=16; NCL=8192
img=bytearray(NCL*CS)
random.seed(11)
def rnd(n): return bytes(random.getrandbits(8) for _ in range(n))
boot=bytearray(512); boot[3:11]=b'NTFS    '; struct.pack_into('<HBH',boot,11,BPS,SPC,0)
struct.pack_into('<Q',boot,0x28,NCL*SPC-1); struct.pack_into('<Q',boot,0x30,MFT_LCN); struct.pack_into('<Q',boot,0x38,MFT_LCN)
boot[0x40]=0xf6  # -10 => 1024-byte records
boot[0x44]=1; boot[510:512]=b'\x55\xaa'; img[0:512]=boot
def runlist(runs): # [(lcn,len)] absolute
    out=b''; prev=0
    for lcn,ln in runs:
        d=lcn-prev; prev=lcn
        lb=(ln.bit_length()+8)//8; ls=ln.to_bytes(lb,'little')
        ob=(abs(d).bit_length()+8)//8; os_=d.to_bytes(ob,'little',signed=True)
        out+=bytes([ob<<4|lb])+ls+os_
    return out+b'\0'
def attr_res(t,content,name_ns=None):
    hdr=struct.pack('<IIBBHHH',t,0,0,0,0,0,0)  # filled below
    body=bytearray(24); content=bytes(content)
    struct.pack_into('<IIBBHHH',body,0,t,0,0,0,0,0,0)
    struct.pack_into('<IHH',body,16,len(content),24,0)
    a=bytes(body)+content; a+=b'\0'*((-len(a))%8); a=bytearray(a); struct.pack_into('<I',a,4,len(a)); return bytes(a)
def attr_nonres(t,runs,size,svcn=0,total=None):
    rl=runlist(runs); a=bytearray(64+len(rl)); a+=b''
    struct.pack_into('<IIBBHHH',a,0,t,0,1,0,0,0,0)
    struct.pack_into('<QQHHI',a,16,svcn,svcn+sum(l for _,l in runs)-1,64,0,0)
    struct.pack_into('<QQQ',a,40,sum(l for _,l in runs)*CS,size,size)
    a[64:64+len(rl)]=rl; a=bytes(a)+b'\0'*((-len(a))%8); a=bytearray(a); struct.pack_into('<I',a,4,len(a)); return bytes(a)
def fname(parent,name,ns,isdir=False):
    nm=name.encode('utf-16le'); c=bytearray(66+len(nm))
    struct.pack_into('<Q',c,0,parent|(1<<48)); struct.pack_into('<Q',c,16,132000000000000000)
    c[64]=len(name); c[65]=ns; c[66:]=nm; return attr_res(0x30,c)
def record(idx,flags,attrs,base=0):
    r=bytearray(REC); r[0:4]=b'FILE'; struct.pack_into('<HH',r,4,0x30,3)
    struct.pack_into('<HHH',r,16,1,1,0x38); struct.pack_into('<H',r,22,flags); struct.pack_into('<II',r,24,0,REC); struct.pack_into('<Q',r,32,base|((1<<48) if base else 0))
    o=0x38
    for a in attrs: r[o:o+len(a)]=a; o+=len(a)
    r[o:o+4]=b'\xff\xff\xff\xff'
    usn=b'\x77\x01'; r[0x30:0x32]=usn
    for i in (1,2): r[0x30+i*2:0x32+i*2]=r[i*512-2:i*512]; r[i*512-2:i*512]=usn
    img[MFT_LCN*CS+idx*REC:MFT_LCN*CS+(idx+1)*REC]=r
used=set(range(0,22)); man=[]
nxt=[22]
def alloc(n): s=nxt[0]; nxt[0]+=n; return s
def put_clusters(lcn,content):
    n=-(-len(content)//CS)
    for i in range(n):
        chunk=content[i*CS:(i+1)*CS]; img[(lcn+i)*CS:(lcn+i)*CS+len(chunk)]=chunk
def add_file(idx,parent,name,content,deleted,frag=None,live=False,overwrite=False,dosname=None,path=''):
    attrs=[]
    if dosname: attrs.append(fname(parent,dosname,2))
    attrs.append(fname(parent,name,1))
    if len(content)<600: attrs.append(attr_res(0x80,content)); runs=[]
    else:
        n=-(-len(content)//CS)
        if frag: # frag = list of chunk cluster counts, placed out-of-order
            starts=[alloc(c) for c in frag]; order=list(range(len(frag)))[::-1] if len(frag)>2 else [1,0]
            # logical order 0..k maps to physical starts in a shuffled order
            runs=[]; 
            for j in range(len(frag)): runs.append((starts[order[j]], frag[order[j]]))
            # write data following logical order
            pos=0
            for (l,c) in runs: put_clusters(l,content[pos:pos+c*CS]); pos+=c*CS
        else:
            l=alloc(n); runs=[(l,n)]; put_clusters(l,content)
        attrs.append(attr_nonres(0x80,runs,len(content)))
        if live or overwrite:
            for l,c in runs:
                for k in range(c): used.add(l+k)
    record(idx,1 if live else 0,attrs)
    man.append(dict(path=path+'/'+name,sha=hashlib.sha256(content).hexdigest(),size=len(content),deleted=not live,overwritten=overwrite,fragments=len(runs) if runs else 0))
def add_dir(idx,parent,name,deleted):
    record(idx,0x02|(0 if deleted else 1),[fname(parent,name,1,True)])
# MFT record 0 ($MFT) and $Bitmap record 6, root dir 5
record(0,1,[fname(5,'$MFT',3),attr_nonres(0x80,[(MFT_LCN,10)],NREC*REC)])
record(5,3,[fname(5,'.',3)])
record(6,1,[fname(5,'$Bitmap',3),attr_nonres(0x80,[(BM_LCN,1)],NCL//8)])
add_dir(24,5,'Documents',True); add_dir(25,5,'Photos',True)
add_file(26,24,'تقرير 2024.docx',rnd(40000),True,frag=[4,3,3],path='/Documents')
add_file(27,25,'holiday.jpg',b'\xff\xd8\xff'+rnd(30000)+b'\xff\xd9',True,frag=[5,4],path='/Photos')
add_file(28,5,'tiny note.txt',b'resident small deleted file\n'*5,True,path='')
add_file(29,5,'overwritten.dat',rnd(12000),True,overwrite=True,path='')
add_file(30,5,'live.txt',rnd(9000),False,live=True,path='')
add_file(31,5,'Annual Report Final.pdf',b'%PDF'+rnd(20000)+b'%%EOF',True,dosname='ANNUAL~1.PDF',path='')
# file whose run list spills into an extension record (very fragmented file)
data=b'\x00\x00\x00\x18ftypmp42'+rnd(150000); n=-(-len(data)//CS); parts=[(0,6),(0,5),(0,6),(0,5),(0,6),(0,5),(0,4)]
tot=sum(c for _,c in parts); assert tot>=n,(tot,n)
phys=[]; 
for k,(c,_) in enumerate(parts): pass
starts=[]; 
for k,(_,cnt) in enumerate(parts): starts.append(alloc(cnt+1)+ (k%2))  # gaps between extents
runs=[(starts[k],parts[k][1]) for k in range(len(parts))]
pos=0
for l,c in runs: put_clusters(l,data[pos:pos+c*CS]); pos+=c*CS
split=3
rec_runs1=runs[:split]; rec_runs2=runs[split:]; vc=sum(c for _,c in rec_runs1)
record(32,0,[fname(5,'big fragmented video.mp4',1),attr_nonres(0x80,rec_runs1,len(data))])
record(33,0,[attr_nonres(0x80,rec_runs2,0,svcn=vc)],base=32)
man.append(dict(path='/big fragmented video.mp4',sha=hashlib.sha256(data).hexdigest(),size=len(data),deleted=True,overwritten=False,fragments=len(runs)))
for c in used:
    img[BM_LCN*CS+(c>>3)]|=1<<(c&7)
open(IMG,'wb').write(img); json.dump(man,open('manifest.json','w'),indent=1,ensure_ascii=False); print(len(man))
