/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
const { probeUdpPort, probeTcpPort } = require('../dist/core/stun.js');
(async () => {
  const results = {};
  try { results.udp = await probeUdpPort(45679, 'sip.newageos.top', 60887); } catch (e) { results.udpError = e.message; }
  try { results.tcp = await probeTcpPort('sip.newageos.top', 60887, { localPort: 45680 }); } catch (e) { results.tcpError = e.message; }
  console.log(JSON.stringify(results));
})();