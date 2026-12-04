// api/lge.js - Vercel Serverless Function (서울 리전 icn1 동작)
const LGE_BASE = "https://www.lge.co.kr";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Referer": "https://www.lge.co.kr/category/refrigerators",
  "Origin": "https://www.lge.co.kr"
};

export default async function handler(req, res) {
  // 1. GitHub Pages에서 호출할 수 있도록 CORS 허용 헤더 설정
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const action = req.query.action;

  try {
    // [기능 1] 모델명 실시간 자동완성 검색 (?action=search&q=S834)
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      const formBody = new URLSearchParams({ keyword, search: keyword });
      const response = await fetch(`${LGE_BASE}/search/autocomplete.lgajax`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
          "Accept": "application/json, text/javascript, */*; q=0.01"
        },
        body: formBody.toString()
      });

      const raw = await response.json();
      const list = raw?.data?.prdtList || raw?.data?.productList || raw?.prdtList || raw?.list || [];

      const items = list.map((item) => {
        const img = item.smallImageAddr || item.mediumImageAddr || item.imageUrl || "";
        const urlPath = item.modelUrlPath || item.pdpUrl || "";
        return {
          modelId: item.modelId || "",
          sku: item.modelName || item.sku || "",
          name: (item.modelDisplayName || item.title || "").replace(/<[^>]*>/g, ""),
          price: item.obsSellingPrice || item.price || "",
          imageUrl: img.startsWith("http") ? img : `${LGE_BASE}${img}`,
          urlPath: urlPath.startsWith("http") ? new URL(urlPath).pathname : urlPath
        };
      });

      return res.status(200).json({ items });
    }

    // [기능 2] 제품 상세 페이지에서 전체 스펙 파싱 (?action=spec&path=/refrigerators/s834mee111)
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

      // CDN 캐시 24시간 적용 (속도 향상)
      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate");
      return res.status(200).json({ path: targetPath, specCount: Object.keys(specs).length, specs });
    }

    // [기능 3] LG닷컴 AI 비교 요약 호출 (?action=ai)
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

    return res.status(200).json({ status: "OK", message: "LGE Proxy Server Running in Seoul (icn1)" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

function parseSpecs(html) {
  const specs = {};
  let match;

  // 패턴 1: 상세페이지 기본 dl > dt / dd 스펙 구조
  const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((match = dlRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v && k.length < 40 && !k.includes("고객센터")) specs[k] = v;
  }

  // 패턴 2: 비교/하이라이트 스펙 구조
  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((match = liRegex.exec(html)) !== null) {
    const k = clean(match[1]);
    const v = clean(match[2]);
    if (k && v) specs[k] = v;
  }

  return specs;
}

function clean(str) {
  return str
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}