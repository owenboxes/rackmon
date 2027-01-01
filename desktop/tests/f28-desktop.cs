// Launch the unchanged package on a separate desktop; never switch the user's desktop.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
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
 // F28_WIZARD=1: the setup is run as a person runs it. Only the default button (id 1: OK, Next, Install, Finish) of
 // the setup's own dialogs on this separate desktop is pressed, and what each dialog says is printed.
 delegate bool Each(IntPtr window,IntPtr data);
 [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desktop,Each each,IntPtr data);
 [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window,Each each,IntPtr data);
 [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr desktop);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out int pid);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder text,int size);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window,StringBuilder text,int size);
 [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window,int id);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
 [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
 [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window,uint message,IntPtr w,IntPtr l);
 [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
 static string TextOf(IntPtr window) { StringBuilder text=new StringBuilder(1024);GetWindowText(window,text,text.Capacity);return text.ToString().Replace("\r"," ").Replace("\n"," "); }
 static void Press(IntPtr desktop,int setup,HashSet<string> seen) {
  EnumDesktopWindows(desktop,delegate(IntPtr window,IntPtr data) {
   int pid;GetWindowThreadProcessId(window,out pid);StringBuilder kind=new StringBuilder(64);GetClassName(window,kind,kind.Capacity);
   if(pid!=setup||kind.ToString()!="#32770"||!IsWindowVisible(window))return true;
   IntPtr button=GetDlgItem(window,1);if(button==IntPtr.Zero||!IsWindowVisible(button)||!IsWindowEnabled(button))return true;
   List<string> parts=new List<string>();
   EnumChildWindows(window,delegate(IntPtr child,IntPtr none) { if(IsWindowVisible(child)) { string part=TextOf(child);if(part.Length>0)parts.Add(part); } return true; },IntPtr.Zero);
   string line="dialog\t"+TextOf(window)+"\t"+TextOf(button)+"\t"+String.Join(" | ",parts.ToArray());
   if(seen.Add(line))Console.WriteLine(line);
   PostMessage(window,0x111,new IntPtr(1),button);return true;
  },IntPtr.Zero);
 }
 static bool Wizard(IntPtr desktop,Info info) {
  bool done=false;
  Thread thread=new Thread(delegate() {
   if(!SetThreadDesktop(desktop))return;
   HashSet<string> seen=new HashSet<string>();DateTime end=DateTime.UtcNow.AddSeconds(240);
   while(DateTime.UtcNow<end) { if(WaitForSingleObject(info.process,1000)==0) { done=true;return; } Press(desktop,info.pid,seen); }
  });
  thread.Start();thread.Join();return done;
 }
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
   CloseHandle(info.thread);int code;
   if(Environment.GetEnvironmentVariable("F28_WIZARD")=="1") { Console.OutputEncoding=new UTF8Encoding(false);if(!Wizard(desktop,info)) { TerminateProcess(info.process,94);CloseHandle(info.process);return 94; } }
   else WaitForSingleObject(info.process,600000);
   GetExitCodeProcess(info.process,out code);CloseHandle(info.process);return code;
  } finally {CloseDesktop(desktop);}
 }
}
