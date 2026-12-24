const express = require('express');
const router = express.Router();
const { attachRouteIndex } = require('../utils/routeIndex');
const {
  startJeeMockTestLogin,
  completeJeeMockTestLogin,
} = require('../controllers/jeeMockTestLoginController');

attachRouteIndex(router, {
  name: 'mock-test-login',
  routes: [
    { method: 'POST', path: '/start' },
    { method: 'POST', path: '/complete' },
  ],
});

router.post('/start', startJeeMockTestLogin);
router.post('/complete', completeJeeMockTestLogin);

module.exports = router;
