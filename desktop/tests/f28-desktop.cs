// Launch the unchanged package on a separate desktop; never switch the user's desktop.
using System;
using System.Runtime.InteropServices;
class F28Desktop {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup { public int cb; public string reserved,desktop,title; public int x,y,w,h,cx,cy,fill,flags; public short show,reserved2; public IntPtr bytes,input,output,error; }
 [StructLayout(LayoutKind.Sequential)] struct Info { public IntPtr process,thread; public int pid,tid; }
 [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateDesktop(string name,IntPtr device,IntPtr mode,int flags,uint access,IntPtr security);
 [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,string command,IntPtr ps,IntPtr ts,bool inherit,int flags,IntPtr env,string cwd,ref Startup startup,out Info info);
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out int code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 static string Quote(string value) { if((value.StartsWith("/D=")||value.StartsWith("_?="))||value.IndexOfAny(new char[]{' ','\t','\"'})<0)return value;return "\""+value.Replace("\"","\\\"")+"\""; }
 static int Main(string[] args) {
  string exe=Environment.GetEnvironmentVariable("F28_EXE");
  if(String.IsNullOrEmpty(exe)||exe.IndexOf("f28",StringComparison.OrdinalIgnoreCase)<0)return 91;
  IntPtr desktop=CreateDesktop("f28-install-check",IntPtr.Zero,IntPtr.Zero,0,0x10000000,IntPtr.Zero);
  if(desktop==IntPtr.Zero)return 92;
  try {
   Startup startup=new Startup();startup.cb=Marshal.SizeOf(startup);startup.desktop="f28-install-check";startup.flags=0x100;startup.input=GetStdHandle(-10);startup.output=GetStdHandle(-11);startup.error=GetStdHandle(-12);
   string command=Quote(exe);foreach(string arg in args)command+=" "+Quote(arg);
   Info info;if(!CreateProcess(exe,command,IntPtr.Zero,IntPtr.Zero,true,0,IntPtr.Zero,null,ref startup,out info))return 93;
   CloseHandle(info.thread);WaitForSingleObject(info.process,600000);int code;GetExitCodeProcess(info.process,out code);CloseHandle(info.process);return code;
  } finally {CloseDesktop(desktop);}
 }
}
