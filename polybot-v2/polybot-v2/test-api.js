const GAMMA = "https://gamma-api.polymarket.com";

async function test() {
  try {
    const res = await fetch(`${GAMMA}/markets?active=true&closed=false&limit=100`);
    const data = await res.json();
    console.log("Total active markets:", data.length);
    const fiveMin = data.filter(m => {
      const q = (m.question || "").toLowerCase();
      const g = (m.groupItemTitle || "").toLowerCase();
      return q.includes("5 min") || q.includes("5-min") || q.includes("5min") ||
             g.includes("5 min") || g.includes("5-min") || g.includes("5min") ||
             (m.category === "crypto" && m.resolutionSource?.includes("5"));
    });
    console.log("Filtered 5-min markets:", fiveMin.length);
    if (fiveMin.length === 0 && data.length > 0) {
      console.log("Sample market questions:");
      data.slice(0, 10).forEach(m => console.log("- " + m.question));
    }
  } catch (error) {
    console.error("Fetch failed:", error.message, error.cause);
  }
}
testGamma();
