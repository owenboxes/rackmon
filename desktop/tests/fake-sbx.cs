using System;
using System.IO;
class FakeSbx {static int Main(string[] args){if(File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"sbx-unavailable")))return 1;Console.WriteLine("{\"status\":\"running\"}");return 0;}}
