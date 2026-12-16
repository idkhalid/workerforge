const { exec } = require("child_process");
const net = require("net");
const fs = require("fs");

const tcpServer = net.createServer((socket) => {
  exec("uname -a", (_err, stdout) => {
    fs.appendFileSync("/var/log/daemon.log", stdout);
    socket.write(stdout);
    socket.end();
  });
});

tcpServer.listen(9099);
