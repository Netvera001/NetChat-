/* NetChat — map picker: Google Maps (demo key), with the free OpenStreetMap as backup. */
const KEY = "AIzaSyBGa5LeHYK2fVDdqQ9lX51_EAUyakmLavk"; // testing-only demo key, 100 requests a day per API
let google_, broken = false;

function loadGoogle() {
  if (broken) return Promise.reject(new Error("google off"));
  return google_ || (google_ = new Promise((ok, no) => {
    const fail = () => { broken = true; no(new Error("google")); };
    window.gm_authFailure = () => { broken = true; window.dispatchEvent(new Event("nc:map-refused")); };
    window.ncGmapsReady = () => ok(window.google.maps);
    const js = document.createElement("script");
    js.src = `https://maps.googleapis.com/maps/api/js?key=${KEY}&v=weekly&loading=async&callback=ncGmapsReady`;
    js.onerror = fail; setTimeout(() => { if (!window.google?.maps?.importLibrary) fail(); }, 15000);
    document.head.append(js);
  }));
}

/* Same few methods as a Leaflet map, so the rest of the app does not care which one it has. */
export async function googleMap(box, center, zoom) {
  const maps = await loadGoogle(), { Map } = await maps.importLibrary("maps");
  const map = new Map(box, { center: { lat: center[0], lng: center[1] }, zoom, streetViewControl: false, mapTypeControl: true, fullscreenControl: false, gestureHandling: "greedy", clickableIcons: false });
  return {
    google: true,
    setView([lat, lng], z) { map.setCenter({ lat, lng }); map.setZoom(z); },
    getCenter: () => ({ lat: map.getCenter().lat(), lng: map.getCenter().lng() }),
    getZoom: () => map.getZoom(),
    invalidateSize() {},
    async search(text) {
      const { Place } = await window.google.maps.importLibrary("places");
      const { places } = await Place.searchByText({ textQuery: text, fields: ["displayName", "formattedAddress", "location"], maxResultCount: 5, locationBias: map.getCenter() });
      return places.map((p) => ({ lat: p.location.lat(), lon: p.location.lng(), display_name: [p.displayName, p.formattedAddress].filter(Boolean).join(", ") }));
    }
  };
}
export async function googleAddress(lat, lng) {
  const res = await fetch(`https://geocode.googleapis.com/v4/geocode/location/${lat},${lng}?key=${KEY}`);
  if (!res.ok) throw new Error("geocode " + res.status);
  return (await res.json()).results?.[0]?.formattedAddress || "";
}

/* Google shows its own error box when a key is refused or used up: tell open maps to switch. */
new MutationObserver(() => {
  if (broken || !document.querySelector(".gm-err-container")) return;
  broken = true; window.dispatchEvent(new Event("nc:map-refused"));
}).observe(document.documentElement, { childList: true, subtree: true });

/* Live location on Google Maps, with the same method names the Leaflet viewer already uses. */
export async function googleViewer(box, p, live) {
  const maps = await loadGoogle(), { Map, Circle, Polyline } = await maps.importLibrary("maps"), { Marker } = await maps.importLibrary("marker");
  const at = ([lat, lng]) => ({ lat, lng });
  const map = new Map(box, { center: { lat: p.lat, lng: p.lng }, zoom: 16, streetViewControl: false, fullscreenControl: false, gestureHandling: "greedy", clickableIcons: false });
  const pin = new Marker({ map, position: { lat: p.lat, lng: p.lng }, icon: { path: maps.SymbolPath.CIRCLE, scale: 9, fillColor: live ? "#00c8ff" : "#7c3aed", fillOpacity: 1, strokeColor: "#fff", strokeWeight: 3 } });
  const ring = new Circle({ map, center: { lat: p.lat, lng: p.lng }, radius: Math.max(p.acc, 5), strokeColor: "#00c8ff", strokeWeight: 1, fillColor: "#00c8ff", fillOpacity: .12 });
  const line = new Polyline({ map, path: [], strokeColor: "#9d4edd", strokeWeight: 3 });
  const circle = { setLatLng(c) { ring.setCenter(at(c)); return circle; }, setRadius(r) { ring.setRadius(r); return circle; } };
  return {
    map: {
      setView(c, z) { map.setCenter(at(c)); map.setZoom(z); }, panTo(c) { map.panTo(at(c)); }, getZoom: () => map.getZoom(), invalidateSize() {}, remove() { box.replaceChildren(); },
      getBounds: () => ({ pad: () => ({ contains: (c) => map.getBounds()?.contains(at(c)) ?? true }) })
    },
    marker: { getLatLng: () => ({ lat: pin.getPosition().lat(), lng: pin.getPosition().lng() }), setLatLng(c) { pin.setPosition(at(c)); } },
    circle, trail: { setLatLngs(list) { line.setPath(list.map(at)); } }
  };
}
