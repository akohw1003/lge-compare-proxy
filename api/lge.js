// api/lge.js - Production Final: LG닷컴 실시간 검색 + 정밀 스펙 파싱 + AI 비교 요약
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

  const action = Array.isArray(req.query.action) ? req.query.action[0] : (req.query.action || "search");

  try {
    // [1] 모델명 / 제품명 실시간 검색
    if (action === "search") {
      const rawQ = Array.isArray(req.query.q) ? req.query.q[0] : req.query.q;
      const keyword = String(rawQ || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      const enc = encodeURIComponent(keyword);
      const url = `${KONG_BASE}/searchsvc/ajax/v2/search/product?keyword=${enc}&page=1&size=15`;

      const r = await fetch(url, {
        method: "GET",
        headers: { ...BROWSER_HEADERS, Accept: "application/json" }
      });

      const json = await r.json();
      const rawNodes = findProductNodes(json);
      const items = deduplicateItems(rawNodes.map(normalizeProductItem).filter(Boolean));

      res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate");
      return res.status(200).json({ count: items.length, items });
    }

    // [2] 제품 상세 스펙 파싱
    if (action === "spec") {
      const rawPath = Array.isArray(req.query.path) ? req.query.path[0] : req.query.path;
      const rawModelId = Array.isArray(req.query.modelId) ? req.query.modelId[0] : req.query.modelId;
      const targetPath = String(rawPath || "").trim();
      const modelId = String(rawModelId || "").trim();

      if (!targetPath || !targetPath.startsWith("/")) {
        return res.status(400).json({ error: "유효한 제품 경로(path)가 필요합니다." });
      }

      const result = await fetchSpecsByUrl(targetPath, modelId);
      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate");
      return res.status(200).json(result);
    }

    // [3] LG닷컴 생성형 AI 비교 요약 연동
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

async function fetchSpecsByUrl(targetPath, modelId) {
  const pageRes = await fetch(`${LGE_BASE}${targetPath}`, {
    headers: { ...BROWSER_HEADERS, Accept: "text/html,application/xhtml+xml" }
  });
  const html = await pageRes.text();
  let specs = parseSpecs(html);

  if (Object.keys(specs).length < 5 && modelId) {
    try {
      const specRes = await fetch(`${LGE_BASE}/mkt/ajax/product/retrieveProductSpec`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: new URLSearchParams({ modelId }).toString()
      });
      const specTxt = await specRes.text();
      specs = { ...specs, ...parseSpecs(specTxt) };
    } catch {}
  }

  return { path: targetPath, specCount: Object.keys(specs).length, specs };
}

function findProductNodes(obj) {
  const results = [];
  function scan(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (node.length > 0 && typeof node[0] === "object" && node[0] !== null) {
        const s = node[0];
        if (s.modelId || s.modelName || s.modelUrlPath || s.sku) {
          results.push(...node);
          return;
        }
      }
      node.forEach(scan);
      return;
    }
    Object.values(node).forEach(scan);
  }
  scan(obj);
  return results;
}

function normalizeProductItem(node) {
  const rawCode = node.modelName || node.salesModelCode || node.sku || "";
  const sku = clean(rawCode).replace(/\.[A-Z0-9]+$/i, "");
  const modelId = clean(node.modelId || "");
  const rawUrl = clean(node.modelUrlPath || node.pdpUrl || "");

  if (!sku || (!rawUrl && !modelId)) return null;
  // 자재 코드 및 소모품 제외
  if (/^(FM-|OC-|OLW|SB-|WA-|SA-)/i.test(sku)) return null;
  if (node.modelGubun === "소모품" || node.compareAvailYn === "N") return null;

  let urlPath = rawUrl;
  if (urlPath.startsWith("http")) {
    try { urlPath = new URL(urlPath).pathname; } catch {}
  }

  const rawImg = node.mediumImageAddr || node.largeImage || node.smallImageAddr || "";
  const imageUrl = rawImg
    ? (rawImg.startsWith("http") ? rawImg : `${LGE_BASE}${rawImg.startsWith("/") ? "" : "/"}${rawImg}`)
    : "";

  // priceInfo / ecData / rentalModelInfo 내부 가격 추출
  const pInfo = parseMaybeJson(node.priceInfo);
  const ecInfo = parseMaybeJson(node.ecData);
  const rInfo = parseMaybeJson(node.rentalModelInfo);

  const benefitPrice = pickNumber(
    pInfo?.maxBenefitPrice,
    pInfo?.benefitPrice,
    pInfo?.obsSellingPrice,
    pInfo?.sellingPrice,
    ecInfo?.discounted_price,
    node.obsSellingPrice
  );

  const originalPrice = pickNumber(
    pInfo?.originalPrice,
    pInfo?.consumerPrice,
    ecInfo?.price,
    node.originalPrice
  );

  const rentPrice = pickNumber(
    rInfo?.maxBenefitPrice,
    rInfo?.benefitPrice,
    rInfo?.carePrice,
    rInfo?.rentalPrice,
    rInfo?.monthlyPrice,
    rInfo?.obsRentalPrice
  );

  return {
    modelId,
    sku,
    name: clean(node.modelDisplayName || sku),
    price: benefitPrice,
    originalPrice,
    rentPrice,
    categoryId: clean(node.categoryId || ""),
    categoryName: clean(node.categoryName || node.superCategoryName || "가전"),
    isDotcomOnly: node.lgecomOnlyFlag === "Y" || node.lgeOnlyFlag === "Y",
    imageUrl,
    urlPath
  };
}

function parseMaybeJson(val) {
  if (!val) return {};
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try { return JSON.parse(val); } catch { return {}; }
  }
  return {};
}

function pickNumber(...candidates) {
  for (const c of candidates) {
    if (c === undefined || c === null || c === "") continue;
    const num = Number(String(c).replace(/[^0-9]/g, ""));
    if (num > 0) return String(num);
  }
  return "";
}

function deduplicateItems(list) {
  const seen = new Set();
  return list.filter(it => {
    if (seen.has(it.sku)) return false;
    seen.add(it.sku);
    return true;
  });
}

function parseSpecs(rawContent) {
  const content = rawContent.replace(/<img[^>]*kcclogo[^>]*>/gi, "KC 인증 필");
  const specs = {};
  let m;

  // 스펙 영역 이후부터 우선 파싱 (상단 마케팅 배너 카피 제외)
  let specScope = content;
  const specMarkerIdx = content.search(/class=["'][^"']*(?:prod-spec|spec-info|spec_list|KRP0010|spec-highlight)[^"']*["']/i);
  if (specMarkerIdx > -1) {
    specScope = content.slice(specMarkerIdx);
  }

  const extractFromHtml = (targetHtml) => {
    const out = {};
    const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
    while ((m = dlRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }

    const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
    while ((m = liRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }

    const trRegex = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
    while ((m = trRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }
    return out;
  };

  Object.assign(specs, extractFromHtml(specScope));
  if (Object.keys(specs).length < 8 && specScope !== content) {
    Object.assign(specs, extractFromHtml(content));
  }

  return specs;
}

function isValidSpecPair(k, v) {
  if (!k || !v || k.length > 35 || v.length > 250) return false;
  if (/고객센터|상담시간|사업자등록|대표이사|통신판매/.test(k)) return false;
  // 상단 마케팅 문구 필터링
  if (/지켜주는|보관하는|맞춘|살려주는|더해주는|완성하는|생각하는|똑똑한\s/.test(k)) return false;
  return true;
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
