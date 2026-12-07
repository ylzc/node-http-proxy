var httpProxy = require('../../lib/http-proxy');
var { Agent } = require('undici');
var dispatcher = new Agent({ connections: 100, keepAliveTimeout: 30000 });

var proxy = httpProxy.createProxy({ target: 'http://whatever.com', undici: dispatcher });

//
// Modify headers of the response before it gets sent
// So that we handle the NLTM authentication response
//
proxy.on('proxyRes', function (proxyRes) {
  var key = 'www-authenticate';
  proxyRes.headers[key] = proxyRes.headers[key] && proxyRes.headers[key].split(',');
});

require('http').createServer(function (req, res) {
  proxy.web(req, res);
}).listen(3000);
