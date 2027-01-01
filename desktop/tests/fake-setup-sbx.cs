// A stand-in sbx for "set up": signed in, and its daemon is stopped until "daemon start --detach" leaves a process
// behind, as the real one does. Its number is written beside this program. That process ends by itself.
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class FakeSetupSbx {
 static int Main(string[] args){
  var mark=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"daemon.pid");
  var line=string.Join(" ",args);
  if(line=="serve"){Thread.Sleep(120000);return 0;}
  if(line=="--version"){Console.WriteLine("sbx version v0.57.0 stand-in");return 0;}
  if(line=="daemon status --format json"){Console.WriteLine(File.Exists(mark)?"{\"status\":\"running\"}":"{\"status\":\"stopped\"}");return 0;}
  if(line=="daemon start --detach"){
   var daemon=Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"serve"){UseShellExecute=false,CreateNoWindow=true});
   File.WriteAllText(mark,daemon.Id.ToString());return 0;
  }
  if(line=="diagnose --format json --no-input"){Console.WriteLine("{\"checks\":[{\"id\":\"authentication\",\"status\":\"pass\"},{\"id\":\"virtualization\",\"status\":\"pass\"},{\"id\":\"global-network-policy\",\"status\":\"pass\"}]}");return 0;}
  if(line=="ls --format json"){Console.WriteLine("[]");return 0;}
  return 1;
 }
}
