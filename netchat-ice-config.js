/* NetChat — optional TURN / extra ICE servers for calls.
 *
 * WHY THIS FILE EXISTS
 * Calls use WebRTC. By default NetChat uses free public STUN servers only. STUN lets two phones discover
 * their public addresses, which works on many home Wi-Fi and mobile networks, but it CANNOT connect two
 * users when either is behind a symmetric NAT, a strict corporate/school firewall, or some carrier-grade
 * NAT mobile networks. Those calls need a TURN relay, which forwards media through a public server.
 * No free Firebase plan can host a TURN relay, and NetChat will not add a paid relay without your approval.
 *
 * IF YOU LATER OBTAIN TURN CREDENTIALS (self-hosted coturn, or any provider you choose), add them here:
 *
 *   window.NETCHAT_ICE_SERVERS = [
 *     { urls: ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"],
 *       username: "YOUR_USER", credential: "YOUR_PASSWORD" }
 *   ];
 *
 * Note: credentials placed in client code are visible to anyone who opens NetChat. Prefer short-lived
 * credentials from your provider if it supports them.
 */
window.NETCHAT_ICE_SERVERS = [];

// Optional: point calls at a local or staging Worker (also set ALLOWED_ORIGINS on that Worker).
// window.NETCHAT_CALLS_API = "http://localhost:8787";
