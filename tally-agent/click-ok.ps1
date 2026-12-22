# CI only: reads any Windows message box on screen and clicks its OK button, as the person would.
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
static string T(IntPtr h){ var s=new StringBuilder(400); GetWindowText(h,s,400); return s.ToString(); } static string C(IntPtr h){ var s=new StringBuilder(100); GetClassName(h,s,100); return s.ToString(); }
public static List<string> Go(){ var o=new List<string>(); EnumWindows((h,l)=>{ if(IsWindowVisible(h)&&C(h)=="#32770"){ var t="["+T(h)+"]"; bool ok=false; EnumChildWindows(h,(c,m)=>{ var x=T(c); if(x!=""){ t+=" "+C(c)+":"+x; if(C(c)=="Button"&&x.Replace("&","")=="OK") ok=true; } return true; },IntPtr.Zero); o.Add((ok?"CLICKED OK ":"SEEN ")+t); if(ok) PostMessage(h,0x0111,(IntPtr)1,IntPtr.Zero); } return true; },IntPtr.Zero); return o; } }
"@
[W]::Go() | Select-Object -Unique
