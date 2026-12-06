// api/lge.js - v4: apiv2.lge.co.kr(Kong API) 정식 연동 버전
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

  const action = req.query.action;

  try {
    // [1] LG닷컴 Kong API 실시간 모델 검색
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      const enc = encodeURIComponent(keyword);
      const kongUrl = `${KONG_BASE}/searchsvc/ajax/v1/search/lyr-autocomplete?keyword=${enc}&page=1&size=15`;

      const kongRes = await fetch(kongUrl, {
        method: "GET",
        headers: {
          ...BROWSER_HEADERS,
          "Accept": "application/json, text/javascript, */*; q=0.01"
        }
      });

      const kongJson = await kongRes.json();
      const items = extractKongProducts(kongJson);

      return res.status(200).json({
        version: "v4",
        count: items.length,
        items,
        // 혹시 필드명이 다를 경우 확인용 요약
        debugKeys: items.length === 0 ? Object.keys(kongJson?.data || kongJson || {}) : undefined,
        rawSample: items.length === 0 ? kongJson?.data : undefined
      });
    }

    // [2] 선택 제품 상세 스펙 파싱
    if (action === "spec") {
      const targetPath = req.query.path;
      const modelId = req.query.modelId || "";
      if (!targetPath || !targetPath.startsWith("/")) {
        return res.status(400).json({ error: "올바른 제품 경로가 아닙니다." });
      }

      const pageRes = await fetch(`${LGE_BASE}${targetPath}`, {
        headers: { ...BROWSER_HEADERS, "Accept": "text/html,application/xhtml+xml" }
      });
      const html = await pageRes.text();
      let specs = parseSpecs(html);

      // 상세페이지 HTML에 스펙이 비어있을 경우 제품 스펙 전용 Ajax 추가 시도
      if (Object.keys(specs).length === 0 && modelId) {
        try {
          const specRes = await fetch(`${LGE_BASE}/mkt/ajax/product/retrieveProductSpec?modelId=${encodeURIComponent(modelId)}`, {
            method: "POST",
            headers: {
              ...BROWSER_HEADERS,
              "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
              "X-Requested-With": "XMLHttpRequest"
            },
            body: new URLSearchParams({ modelId }).toString()
          });
          const specText = await specRes.text();
          specs = parseSpecs(specText);
        } catch {}
      }

      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate");
      return res.status(200).json({
        path: targetPath,
        specCount: Object.keys(specs).length,
        specs
      });
    }

    // [3] LG닷컴 생성형 AI 비교 요약 연동
    if (action === "ai" && req.method === "POST") {
      const { modelIds = [], category = "가전" } = req.body || {};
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

    return res.status(200).json({ status: "OK", version: "v4" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// Kong 검색 응답 JSON에서 제품 배열 추출
function extractKongProducts(obj) {
  const found = [];
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }

    const rawSku = node.sku || node.modelName || node.modelCode || node.mdlNm || node.repModelName || "";
    const rawUrl = node.modelUrlPath || node.pdpUrl || node.linkUrl || node.url || node.prdUrl || "";
    const rawName =
      node.modelDisplayName ||
      node.title ||
      node.prodName ||
      node.prdNm ||
      node.korName ||
      "";

    const sku = clean(rawSku).replace(/\.AKOR$/i, "");

    if (sku && /^[A-Z0-9._/-]{4,30}$/i.test(sku) && (rawUrl || node.modelId) && !seen.has(sku)) {
      seen.add(sku);
      const rawImg =
        node.smallImageAddr ||
        node.mediumImageAddr ||
        node.largeImageAddr ||
        node.imageUrl ||
        node.imgUrl ||
        node.thumbUrl ||
        "";

      let urlPath = clean(rawUrl);
      if (urlPath.startsWith("http")) {
        try { urlPath = new URL(urlPath).pathname; } catch {}
      }

      found.push({
        modelId: clean(node.modelId || node.mdlId || ""),
        sku,
        name: clean(rawName) || sku,
        price: node.obsSellingPrice || node.benefitPrice || node.salePrice || node.price || "",
        imageUrl: rawImg ? (rawImg.startsWith("http") ? rawImg : `${LGE_BASE}${rawImg}`) : "",
        urlPath
      });
    }

    Object.values(node).forEach(walk);
  }

  walk(obj);
  return found;
}

// HTML 및 JSON 내 스펙 데이터 통합 파서
function parseSpecs(content) {
  const specs = {};
  let m;

  // 1) JSON 형태 스펙 (specName / specValue 등)
  if (content.trim().startsWith("{")) {
    try {
      walkSpecJson(JSON.parse(content), specs);
    } catch {}
  }

  const nextMatch = content.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) {
    try { walkSpecJson(JSON.parse(nextMatch[1]), specs); } catch {}
  }

  // 2) dt / dd 구조
  const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((m = dlRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v && k.length < 40 && !k.includes("고객센터")) specs[k] = v;
  }

  // 3) 비교/상세 하이라이트 구조
  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((m = liRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v) specs[k] = v;
  }

  // 4) th / td 구조
  const trRegex = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  while ((m = trRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v && k.length < 40) specs[k] = v;
  }

  return specs;
}

function walkSpecJson(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(n => walkSpecJson(n, out));
    return;
  }
  const k = node.specName || node.name || node.title;
  const v = node.specValue || node.value || node.subTitle;
  if (typeof k === "string" && typeof v === "string" && k.length < 40 && v.length < 200) {
    out[clean(k)] = clean(v);
  }
  Object.values(node).forEach(val => walkSpecJson(val, out));
}

function clean(str) {
  return String(str || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
