// api/lge.js - v5: 통합검색 본문 API 및 비교하기 스펙 엔진 경로 추출 버전
const LGE_BASE = "https://www.lge.co.kr";
const KONG_BASE = "https://apiv2.lge.co.kr";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Origin": "https://www.lge.co.kr",
  "Referer": "https://www.lge.co.kr/"
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const keyword = (req.query.q || "S834").trim();
  const enc = encodeURIComponent(keyword);

  try {
    // 1) 검색 결과 페이지에서 Next.js 청크 스크립트 목록 확보
    const searchHtml = await fetchSafe(`${LGE_BASE}/search/result?search=${enc}`, 4000);
    const chunkUrls = [];
    const scriptRegex = /src=["'](https:\/\/www\.lge\.co\.kr\/sch\/_next\/static\/chunks\/[^"']+\.js)["']/gi;
    let m;
    while ((m = scriptRegex.exec(searchHtml)) !== null) {
      const u = m[1];
      if (!/polyfills|webpack|main-app|error-|not-found/i.test(u)) {
        chunkUrls.push(u);
      }
    }

    // 2) 검색 청크 + 공통/비교 스크립트 병렬 스캔
    const [chunkTexts, intJs, cmpJs, commonJs] = await Promise.all([
      Promise.all(chunkUrls.map(u => fetchSafe(u, 3500))),
      fetchSafe(`${LGE_BASE}/lg5-common/js/search/integratedSearch.min.js`, 3500),
      fetchSafe(`${LGE_BASE}/lg5-common/js/store/compareResult-3.0.0.min.js`, 3500),
      fetchSafe(`${LGE_BASE}/lg5-common/js/lg.common.min.js`, 3500)
    ]);

    const schApiSnippets = [];
    const schEndpointPaths = new Set();

    chunkTexts.forEach((txt, idx) => {
      if (!txt) return;
      // /ajax/v1/ 또는 searchsvc 경로 추출
      const pathMatches = txt.match(/\/[a-zA-Z0-9/_-]*ajax\/v[0-9]\/[a-zA-Z0-9/_-]+/g) || [];
      pathMatches.forEach(p => schEndpointPaths.add(p));

      const s1 = findSnippets(txt, "searchsvc", 3, 60, 260);
      const s2 = findSnippets(txt, "/ajax/v1/", 3, 60, 260);
      if (s1.length || s2.length) {
        schApiSnippets.push({
          chunk: chunkUrls[idx].split("/").pop(),
          matches: [...s1, ...s2].slice(0, 4)
        });
      }
    });

    return res.status(200).json({
      version: "v5",
      discoveredPaths: [...schEndpointPaths],
      schApiSnippets,
      autoCompleteCallback: findSnippets(intJs, "lyr-autocomplete", 1, 20, 750),
      compareCookieLogic: findSnippetsCaseInsensitive(commonJs, "comparecart", 4, 80, 260),
      compareResultLogic: findSnippetsCaseInsensitive(cmpJs, "lgajax", 5, 100, 220)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function fetchSafe(url, timeoutMs = 3500) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: BROWSER_HEADERS, signal: ctrl.signal });
    return r.ok ? await r.text() : "";
  } catch {
    return "";
  } finally {
    clearTimeout(id);
  }
}

function findSnippets(source, keyword, maxCount, before, after) {
  if (!source) return [];
  const out = [];
  let idx = 0;
  while (out.length < maxCount && (idx = source.indexOf(keyword, idx)) !== -1) {
    out.push(source.slice(Math.max(0, idx - before), idx + after));
    idx += keyword.length;
  }
  return out;
}

function findSnippetsCaseInsensitive(source, keyword, maxCount, before, after) {
  if (!source) return [];
  const lower = source.toLowerCase();
  const target = keyword.toLowerCase();
  const out = [];
  let idx = 0;
  while (out.length < maxCount && (idx = lower.indexOf(target, idx)) !== -1) {
    out.push(source.slice(Math.max(0, idx - before), idx + after));
    idx += target.length;
  }
  return out;
}
