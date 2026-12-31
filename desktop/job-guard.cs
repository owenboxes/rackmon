using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
// Only the launched backend belongs to this job. Closing the guard kills its tree.
class Guard {
 [StructLayout(LayoutKind.Sequential)] struct IO {public ulong a,b,c,d,e,f;}
 [StructLayout(LayoutKind.Sequential)] struct Basic {public long a,b;public uint flags;public UIntPtr min,max;public uint active;public UIntPtr affinity;public uint priority,scheduling;}
 [StructLayout(LayoutKind.Sequential)] struct Extended {public Basic basic;public IO io;public UIntPtr a,b,c,d;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {public int cb;public string reserved,desktop,title;public int x,y,xsize,ysize,xcount,ycount,fill,flags;public short show,reserved2;public IntPtr reserved3,input,output,error;}
 [StructLayout(LayoutKind.Sequential)] struct Info {public IntPtr process,thread;public uint pid,tid;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j,int c,ref Extended e,uint n);
 [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string a,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup s,out Info i);
 [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr t);
 [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr p,uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
 [DllImport("kernel32.dll")] static extern uint WaitForMultipleObjects(uint n,IntPtr[] h,bool all,uint ms);
 [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
 static string Quote(string s){var b=new StringBuilder("\"");int slash=0;foreach(char c in s){if(c=='\\'){slash++;continue;}if(c=='\"'){b.Append('\\',slash*2+1);b.Append(c);}else{b.Append('\\',slash);b.Append(c);}slash=0;}b.Append('\\',slash*2);b.Append('"');return b.ToString();}
 static int Main(string[] args){
  if(args.Length<3)return 2;
  IntPtr parent=OpenProcess(0x100000,false,int.Parse(args[0]));if(parent==IntPtr.Zero)return 3;
  IntPtr job=CreateJobObject(IntPtr.Zero,null);Info info=new Info();
  try{
   var limits=new Extended();limits.basic.flags=0x2000;
   if(job==IntPtr.Zero||!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(limits)))return 4;
   var s=new Startup();s.cb=Marshal.SizeOf(s);s.flags=0x100;s.input=GetStdHandle(-10);s.output=GetStdHandle(-11);s.error=GetStdHandle(-12);
   var cmd=new StringBuilder();for(int i=1;i<args.Length;i++){if(i>1)cmd.Append(' ');cmd.Append(Quote(args[i]));}
   if(!CreateProcess(args[1],cmd,IntPtr.Zero,IntPtr.Zero,true,0x08000004,IntPtr.Zero,null,ref s,out info))return 5;
   if(!AssignProcessToJobObject(job,info.process)){TerminateProcess(info.process,6);return 6;}
   if(ResumeThread(info.thread)==0xffffffff){TerminateProcess(info.process,7);return 7;}
   uint ended=WaitForMultipleObjects(2,new[]{parent,info.process},false,0xffffffff);
   uint code;if(ended==1&&GetExitCodeProcess(info.process,out code))return (int)code;
   return ended==0?0:8;
  }finally{CloseHandle(job);CloseHandle(parent);if(info.thread!=IntPtr.Zero)CloseHandle(info.thread);if(info.process!=IntPtr.Zero)CloseHandle(info.process);}
 }
}
