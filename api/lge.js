// api/lge.js - GET 방식 전환 + Next.js(__NEXT_DATA__) 및 다중 엔드포인트 완벽 대응 버전
const LGE_BASE = "https://www.lge.co.kr";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Referer": "https://www.lge.co.kr/search/result",
  "Origin": "https://www.lge.co.kr"
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const action = req.query.action;

  try {
    // [1] 모델명 실시간 검색
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      let items = [];
      const debug = {};
      const enc = encodeURIComponent(keyword);

      // 시도 1: GET 방식 자동완성 API 호출 (search & keyword 파라미터 모두 전달)
      const autoUrl = `${LGE_BASE}/search/autocomplete.lgajax?search=${enc}&keyword=${enc}&force=false`;
      const autoRes = await fetch(autoUrl, {
        method: "GET",
        headers: {
          ...BROWSER_HEADERS,
          "X-Requested-With": "XMLHttpRequest",
          "Accept": "application/json, text/javascript, */*; q=0.01"
        }
      });

      const autoText = await autoRes.text();
      debug.autoGetStatus = autoRes.status;
      debug.autoPreview = autoText.slice(0, 200);

      try {
        const autoJson = JSON.parse(autoText);
        items = extractProductsDeep(autoJson);
      } catch {}

      // 시도 2: 통합검색 API 엔드포인트 후보 순차 조회 (GET & POST)
      if (items.length === 0) {
        const apiCandidates = [
          {
            url: `${LGE_BASE}/mkt/api/search/retrieveSearchProductList.lgajax?search=${enc}&page=1&size=10`,
            method: "GET"
          },
          {
            url: `${LGE_BASE}/search/retrieveSearchAll.lgajax?search=${enc}`,
            method: "GET"
          },
          {
            url: `${LGE_BASE}/search/resultUnit?search=${enc}&unitName=product`,
            method: "GET"
          }
        ];

        for (const cand of apiCandidates) {
          try {
            const r = await fetch(cand.url, {
              method: cand.method,
              headers: {
                ...BROWSER_HEADERS,
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "application/json, text/html, */*"
              }
            });
            const txt = await r.text();
            if (txt.trim().startsWith("{")) {
              const j = JSON.parse(txt);
              const extracted = extractProductsDeep(j);
              if (extracted.length > 0) {
                items = extracted;
                debug.matchedEndpoint = cand.url;
                break;
              }
            }
          } catch {}
        }
      }

      // 시도 3: 검색 결과 HTML(23만 자) 내부의 __NEXT_DATA__ 및 링크/스크립트 직접 파싱
      if (items.length === 0) {
        const htmlRes = await fetch(`${LGE_BASE}/search/result?search=${enc}`, {
          headers: BROWSER_HEADERS
        });
        const html = await htmlRes.text();
        debug.htmlStatus = htmlRes.status;
        items = extractFromSearchHtml(html, debug);
      }

      return res.status(200).json({ count: items.length, items, debug });
    }

    // [2] 제품 상세 페이지 스펙 파싱 (?action=spec&path=/refrigerators/s834mee111)
    if (action === "spec") {
      const targetPath = req.query.path;
      if (!targetPath || !targetPath.startsWith("/")) {
        return res.status(400).json({ error: "올바른 제품 경로가 아닙니다." });
      }

      const pageRes = await fetch(`${LGE_BASE}${targetPath}`, {
        headers: { ...BROWSER_HEADERS, "Accept": "text/html,application/xhtml+xml" }
      });
      const html = await pageRes.text();
      const specs = parseSpecs(html);

      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate");
      return res.status(200).json({
        path: targetPath,
        pageStatus: pageRes.status,
        specCount: Object.keys(specs).length,
        specs
      });
    }

    // [3] AI 비교 요약
    if (action === "ai" && req.method === "POST") {
      const { modelIds = [], category = "냉장고" } = req.body || {};
      const payload = {
        process: "MD_comparison",
        user_info: { user_id: "TMP20240101" },
        query: { sales_target: "B2C", question: modelIds, category },
        from: "LGE.COM",
        to: "KGQA"
      };

      const aiRes = await fetch(`${LGE_BASE}/stream/kgqam/rest_api`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: JSON.stringify(payload)
      });

      const summary = await aiRes.text();
      return res.status(200).json({ summary });
    }

    return res.status(200).json({ status: "OK" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// JSON 객체 트리 전체 탐색으로 제품 리스트 추출
function extractProductsDeep(obj) {
  const found = [];
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }

    const sku = node.modelName || node.sku || node.model_sku || node.modelCode || "";
    const urlPath = node.modelUrlPath || node.pdpUrl || node.linkUrl || node.url || "";
    const name =
      node.modelDisplayName ||
      node.modelDisplayNamePlusSpec ||
      node.model_name ||
      node.prodName ||
      node.title ||
      "";

    if (
      sku &&
      typeof sku === "string" &&
      /^[A-Z0-9-]{5,}$/i.test(clean(sku)) &&
      (urlPath || node.modelId) &&
      !seen.has(sku)
    ) {
      const cleanSku = clean(sku);
      seen.add(cleanSku);
      const img =
        node.smallImageAddr ||
        node.mediumImageAddr ||
        node.largeImageAddr ||
        node.imageUrl ||
        node.thumbUrl ||
        "";

      let finalPath = urlPath;
      if (finalPath && finalPath.startsWith("http")) {
        try { finalPath = new URL(finalPath).pathname; } catch {}
      }

      found.push({
        modelId: node.modelId || node.model_id || "",
        sku: cleanSku,
        name: clean(name) || cleanSku,
        price: node.obsSellingPrice || node.benefitPrice || node.salePrice || node.price || "",
        imageUrl: img ? (img.startsWith("http") ? img : `${LGE_BASE}${img}`) : "",
        urlPath: finalPath || `/${cleanSku.toLowerCase()}`
      });
    }

    Object.values(node).forEach(walk);
  }

  walk(obj);
  return found;
}

// 검색 결과 HTML 내부에서 __NEXT_DATA__ 또는 ajax URL 및 제품 카드 추출
function extractFromSearchHtml(html, debug) {
  // 1) Next.js __NEXT_DATA__ JSON 파싱
  const nextMatch = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) {
    debug.hasNextData = true;
    try {
      const nextJson = JSON.parse(nextMatch[1]);
      const items = extractProductsDeep(nextJson);
      if (items.length > 0) return items;
    } catch {}
  }

  // 2) 검색 페이지가 실제로 사용하는 ajax URL 힌트 수집 (디버깅용)
  const ajaxHints = [...new Set((html.match(/\/[a-zA-Z0-9/_-]+\.lgajax/g) || []))];
  debug.foundAjaxUrls = ajaxHints.slice(0, 15);

  // 3) a 태그 href 중 제품 상세 링크 직접 수집
  const items = [];
  const seen = new Set();
  const linkRegex = /href=["'](\/[a-z0-9-]+\/([a-z0-9]{7,15}))["']/gi;
  let m;
  while ((m = linkRegex.exec(html)) !== null) {
    const path = m[1];
    const slug = m[2].toUpperCase();
    if (!path.includes("/story/") && !path.includes("/support/") && !path.includes("/category/") && !seen.has(slug)) {
      seen.add(slug);
      items.push({
        modelId: "",
        sku: slug,
        name: slug,
        price: "",
        imageUrl: "",
        urlPath: path
      });
    }
  }
  return items;
}

// 상세 페이지 HTML에서 스펙 전체 추출 (일반 HTML + __NEXT_DATA__ 모두 지원)
function parseSpecs(html) {
  const specs = {};
  let match;

  // 1) __NEXT_DATA__ 안에 스펙 배열이 있는 경우 추출
  const nextMatch = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) {
    try {
      const nextJson = JSON.parse(nextMatch[1]);
      walkSpecs(nextJson, specs);
    } catch {}
  }

  // 2) dt / dd 구조
  const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((match = dlRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v && k.length < 40 && !k.includes("고객센터")) specs[k] = v;
  }

  // 3) spec-highlight 구조
  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((match = liRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v) specs[k] = v;
  }

  // 4) th / td 테이블 구조
  const trRegex = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  while ((match = trRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v && k.length < 40) specs[k] = v;
  }

  return specs;
}

function walkSpecs(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(n => walkSpecs(n, out));
    return;
  }
  const key = node.specName || node.title || node.name;
  const val = node.specValue || node.value || node.subTitle;
  if (typeof key === "string" && typeof val === "string" && key.length < 40 && val.length < 200) {
    out[clean(key)] = clean(val);
  }
  Object.values(node).forEach(v => walkSpecs(v, out));
}

function clean(str) {
  return String(str || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
