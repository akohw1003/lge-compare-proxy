// api/lge.js - Next.js RSC 스트림 해독 + LG닷컴 내부 Kong API 자동 역추적 버전
const LGE_BASE = "https://www.lge.co.kr";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Referer": "https://www.lge.co.kr/",
  "Origin": "https://www.lge.co.kr"
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const action = req.query.action;

  try {
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      const enc = encodeURIComponent(keyword);
      const debug = { version: "v3" };
      let items = [];

      // 1) 검색 페이지 HTML 및 Next.js App Router 스트림(__next_f) 해독
      const searchRes = await fetch(`${LGE_BASE}/search/result?search=${enc}`, {
        headers: BROWSER_HEADERS
      });
      const html = await searchRes.text();
      const unescapedRsc = decodeNextRscStream(html);

      const combinedText = html + "\n" + unescapedRsc;
      const upperIdx = combinedText.toUpperCase().indexOf(keyword.toUpperCase() + "M");
      debug.foundKeywordInHtml = upperIdx > -1;
      if (upperIdx > -1) {
        debug.keywordContext = combinedText.slice(Math.max(0, upperIdx - 120), upperIdx + 300);
      }

      // RSC 스트림 내 제품 JSON 추출 시도
      items = extractProductsFromText(unescapedRsc || html);

      // 2) 만약 HTML 내부에 없다면(100% 클라이언트 API 호출 구조), LG닷컴 실제 JS 번들에서 내부 API 주소 자동 추출
      if (items.length === 0) {
        // 검색 페이지에 연결된 script 태그 목록 확인
        const scriptTags = [];
        let pos = 0;
        while ((pos = html.indexOf("<script", pos)) !== -1) {
          const end = html.indexOf(">", pos);
          if (end === -1) break;
          const tag = html.slice(pos, end + 1);
          const srcMatch = tag.match(/src=["']([^"']+)["']/i);
          if (srcMatch) scriptTags.push(srcMatch[1]);
          pos = end + 1;
        }
        debug.searchPageScripts = scriptTags.filter(s => !s.includes("gtm") && !s.includes("criteo"));

        // LG닷컴 검색/공통 스크립트 병렬 로드하여 실제 Kong API 경로 및 비교 쿠키 키 추출
        const [intJs, commonJs] = await Promise.all([
          fetchTextSafe(`${LGE_BASE}/lg5-common/js/search/integratedSearch.min.js`),
          fetchTextSafe(`${LGE_BASE}/lg5-common/js/lg.common.min.js`)
        ]);

        debug.intJsLen = intJs.length;
        debug.intKongCalls = findSnippets(intJs, "requestKongAjax", 5, 30, 220);
        debug.intAjaxPaths = findSnippets(intJs, "/ajax/", 6, 40, 160);
        debug.intAutoSnippets = findSnippets(intJs, "autocomplete", 3, 60, 200);
        debug.kongDefinition = findSnippets(commonJs, "requestKongAjax", 2, 30, 420);
        debug.compareCookieDef = findSnippets(commonJs, "compare-products", 2, 120, 220);
      }

      return res.status(200).json({ count: items.length, items, debug });
    }

    if (action === "spec") {
      const targetPath = req.query.path;
      if (!targetPath || !targetPath.startsWith("/")) {
        return res.status(400).json({ error: "올바른 제품 경로가 아닙니다." });
      }
      const pageRes = await fetch(`${LGE_BASE}${targetPath}`, { headers: BROWSER_HEADERS });
      const html = await pageRes.text();
      const specs = parseSpecs(html);
      return res.status(200).json({ path: targetPath, specCount: Object.keys(specs).length, specs });
    }

    return res.status(200).json({ status: "OK", version: "v3" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function fetchTextSafe(url) {
  try {
    const r = await fetch(url, { headers: BROWSER_HEADERS });
    return r.ok ? await r.text() : `HTTP_${r.status}`;
  } catch (e) {
    return `ERR_${e.message}`;
  }
}

// Next.js self.__next_f.push([1,"..."]) 스트림 문자열 복원
function decodeNextRscStream(html) {
  const chunks = [];
  const marker = "self.__next_f.push([1,";
  let idx = 0;
  while ((idx = html.indexOf(marker, idx)) !== -1) {
    const startQuote = html.indexOf('"', idx + marker.length);
    const endScript = html.indexOf("])</script>", startQuote);
    if (startQuote !== -1 && endScript !== -1) {
      const rawLiteral = html.slice(startQuote, endScript);
      try {
        chunks.push(JSON.parse(rawLiteral));
      } catch {}
    }
    idx += marker.length;
  }
  return chunks.join("\n");
}

// 특정 키워드 주변 코드를 안전하게 잘라내는 역추적 유틸
function findSnippets(source, keyword, maxCount, before, after) {
  if (!source || source.length < 20) return [source];
  const out = [];
  let idx = 0;
  while (out.length < maxCount && (idx = source.indexOf(keyword, idx)) !== -1) {
    out.push(source.slice(Math.max(0, idx - before), idx + after));
    idx += keyword.length;
  }
  return out;
}

function extractProductsFromText(text) {
  const items = [];
  const seen = new Set();
  const regex = /"modelName"\s*:\s*"([A-Z0-9.-]{5,20})"/gi;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const sku = m[1];
    if (seen.has(sku)) continue;
    const block = text.slice(Math.max(0, m.index - 400), m.index + 600);
    const idMatch = block.match(/"modelId"\s*:\s*"(MD[0-9]+)"/);
    const nameMatch = block.match(/"modelDisplayName"\s*:\s*"([^"]+)"/);
    const urlMatch = block.match(/"modelUrlPath"\s*:\s*"([^"]+)"/);
    const imgMatch = block.match(/"(?:small|medium|large)ImageAddr"\s*:\s*"([^"]+)"/);
    const priceMatch = block.match(/"(?:obsSellingPrice|benefitPrice|price)"\s*:\s*([0-9]+)/);

    if (idMatch || urlMatch) {
      seen.add(sku);
      const img = imgMatch ? imgMatch[1] : "";
      items.push({
        modelId: idMatch ? idMatch[1] : "",
        sku,
        name: nameMatch ? nameMatch[1].replace(/<[^>]+>/g, "") : sku,
        price: priceMatch ? priceMatch[1] : "",
        imageUrl: img ? (img.startsWith("http") ? img : `${LGE_BASE}${img}`) : "",
        urlPath: urlMatch ? urlMatch[1] : ""
      });
    }
  }
  return items;
}

function parseSpecs(html) {
  const specs = {};
  const rsc = decodeNextRscStream(html);
  const full = html + "\n" + rsc;

  let m;
  const specJsonRegex = /"specName"\s*:\s*"([^"]+)"\s*,\s*"specValue"\s*:\s*"([^"]+)"/g;
  while ((m = specJsonRegex.exec(full)) !== null) {
    specs[clean(m[1])] = clean(m[2]);
  }

  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((m = liRegex.exec(html)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v) specs[k] = v;
  }
  return specs;
}

function clean(str) {
  return String(str || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
