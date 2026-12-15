// Windows Script Host JScript, executed by wscript.exe rather than Node.
// The GUI host applies SW_HIDE before creating the Node supervisor.
try {
  var shell = new ActiveXObject("WScript.Shell");
  if (WScript.Arguments.length === 1 && WScript.Arguments.Item(0) === "--check") {
    WScript.Quit(0);
  }
  if (WScript.Arguments.length === 6 && WScript.Arguments.Item(0) === "--node"
      && WScript.Arguments.Item(2) === "--cli" && WScript.Arguments.Item(4) === "--home") {
    var node = WScript.Arguments.Item(1);
    var cli = WScript.Arguments.Item(3);
    var home = WScript.Arguments.Item(5);
    if (!node || !cli || !home || /"/.test(node + cli + home)) {
      throw new Error("Expected a Node executable, CLI entry point, and service home.");
    }
    var supervisor = '"' + node + '" "' + cli + '" daemon-supervisor --originrouter-service-home "' + home + '"';
    WScript.Quit(shell.Run(supervisor, 0, true));
  }
  if (WScript.Arguments.length !== 2 || WScript.Arguments.Item(0) !== "--encoded-command") {
    throw new Error("Expected an encoded service command.");
  }
  var encoded = WScript.Arguments.Item(1);
  if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) {
    throw new Error("Invalid encoded service command.");
  }
  var root = shell.ExpandEnvironmentStrings("%SystemRoot%");
  var command = '"' + root + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"'
    + " -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + encoded;
  WScript.Quit(shell.Run(command, 0, true));
} catch (error) {
  WScript.Echo("OriginRouter service launcher: " + error.message);
  WScript.Quit(1);
}
