let app;
let loadError = null;

try {
  app = require('../server');
} catch (err) {
  loadError = err;
  console.error('Failed to load server.js:', err);
}

module.exports = (req, res) => {
  if (loadError) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Server initialization failed', details: loadError.message }));
    return;
  }
  return app(req, res);
};
