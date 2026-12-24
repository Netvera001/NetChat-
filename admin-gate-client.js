export async function gate(user, action, body = {}) {
  const r = await fetch(`${window.NETCHAT_VERA_API_URL}/v1/admin-gate/${action}`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + await user.getIdToken() }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || "Request failed."), { status: r.status });
  return d;
}
