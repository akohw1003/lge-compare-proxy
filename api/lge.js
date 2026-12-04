// api/lge.js - LG닷컴 다중 검색 API 대응 + 딥 파서 버전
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
    // [1] 모델명 실시간 검색 (자동완성 API + 통합검색 API 이중 조회)
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      let items = [];
      const debug = {};

      // 시도 1: 자동완성 API (search 파라미터)
      const autoBody = new URLSearchParams({ search: keyword, keyword: keyword });
      const autoRes = await fetch(`${LGE_BASE}/search/autocomplete.lgajax`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
          "Accept": "application/json, text/javascript, */*; q=0.01"
        },
        body: autoBody.toString()
      });

      const autoText = await autoRes.text();
      debug.autoStatus = autoRes.status;

      try {
        const autoJson = JSON.parse(autoText);
        debug.autoTopKeys = Object.keys(autoJson || {});
        debug.autoDataKeys = Object.keys(autoJson?.data || {});
        items = extractProductsDeep(autoJson);
      } catch {
        debug.autoNonJson = autoText.slice(0, 150);
      }

      // 시도 2: 자동완성에서 제품 배열이 안 나왔을 경우 -> 통합검색 결과 유닛 API 호출
      if (items.length === 0) {
        const unitBody = new URLSearchParams({
          search: keyword,
          unit: "product",
          sort: "best",
          page: "1"
        });
        const unitRes = await fetch(`${LGE_BASE}/search/resultUnit.lgajax`, {
          method: "POST",
          headers: {
            ...BROWSER_HEADERS,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, text/javascript, */*; q=0.01"
          },
          body: unitBody.toString()
        });

        const unitText = await unitRes.text();
        debug.unitStatus = unitRes.status;
        try {
          const unitJson = JSON.parse(unitText);
          debug.unitDataKeys = Object.keys(unitJson?.data || unitJson || {});
          items = extractProductsDeep(unitJson);
        } catch {
          debug.unitNonJson = unitText.slice(0, 150);
        }
      }

      // 시도 3: 검색 결과 웹페이지 HTML 내 JSON 데이터 추출
      if (items.length === 0) {
        const htmlRes = await fetch(`${LGE_BASE}/search/result?search=${encodeURIComponent(keyword)}`, {
          headers: BROWSER_HEADERS
        });
        const html = await htmlRes.text();
        debug.htmlStatus = htmlRes.status;
        debug.htmlLen = html.length;
        items = extractProductsFromHtml(html);
      }

      return res.status(200).json({ count: items.length, items, debug });
    }

    // [2] 제품 상세 스펙 파싱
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

// JSON 구조 깊숙이 어디에 있든 제품 객체(modelName/sku 포함)를 모두 찾아내는 함수
function extractProductsDeep(obj) {
  const found = [];
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }

    const sku = node.modelName || node.sku || node.model_sku || "";
    const urlPath = node.modelUrlPath || node.pdpUrl || node.url || "";
    const name = node.modelDisplayName || node.model_name || node.title || node.prodName || "";

    if (sku && urlPath && typeof sku === "string" && !seen.has(sku)) {
      seen.add(sku);
      const img = node.smallImageAddr || node.mediumImageAddr || node.largeImageAddr || node.imageUrl || "";
      found.push({
        modelId: node.modelId || node.model_id || "",
        sku: clean(sku),
        name: clean(name),
        price: node.obsSellingPrice || node.benefitPrice || node.price || "",
        imageUrl: img ? (img.startsWith("http") ? img : `${LGE_BASE}${img}`) : "",
        urlPath: urlPath.startsWith("http") ? new URL(urlPath).pathname : urlPath
      });
    }

    Object.values(node).forEach(walk);
  }

  walk(obj);
  return found;
}

// HTML 내 data-ec-product 속성에서 제품 추출
function extractProductsFromHtml(html) {
  const found = [];
  const seen = new Set();
  const regex = /data-ec-product=['"]([^'"]+)['"]/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    try {
      const decoded = m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      const data = JSON.parse(decoded);
      const sku = data.model_sku || data.modelName;
      if (sku && !seen.has(sku)) {
        seen.add(sku);
        found.push({
          modelId: data.model_id || "",
          sku,
          name: data.model_name || "",
          price: data.discounted_price || data.price || "",
          imageUrl: data.model_id ? `${LGE_BASE}/kr/images/refrigerators/${data.model_id.toLowerCase()}/${data.model_id.toLowerCase()}-350x350.jpg` : "",
          urlPath: `/search/result?search=${encodeURIComponent(sku)}`
        });
      }
    } catch {}
  }
  return found;
}

function parseSpecs(html) {
  const specs = {};
  let match;

  const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((match = dlRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v && k.length < 40 && !k.includes("고객센터")) specs[k] = v;
  }

  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((match = liRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v) specs[k] = v;
  }

  return specs;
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
