async function sendLikesBatch(order) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const batches = Math.max(1, Math.ceil(Number(order.likesCount || 100) / 100));

  const requests = Array.from({ length: batches }, async () => {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "bd"));
    if (apiKey) url.searchParams.set("key", apiKey);

    try {
      const resp = await fetch(url.toString(), {
        headers: apiKey ? { "x-api-key": apiKey } : {},
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok && !data.message && !data.error) {
        data.message = `HTTP ${resp.status}`;
      }
      return data;
    } catch (e) {
      return { message: e.message || "API error" };
    }
  });

  const results = await Promise.all(requests);

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let totalGiven = 0;
  let lastMessage = "";

  for (const data of results) {
    const nick = data.PlayerNickname || data.nickname || data.name || "";
    if (nick && !nickname) nickname = nick;

    const beforeVal = Number(data.LikesbeforeCommand ?? data.likesBefore ?? data.likes_before);
    const afterVal = Number(data.LikesafterCommand ?? data.likesAfter ?? data.likes_after);
    const givenVal = Number(data.LikesGivenByAPI ?? data.likesGiven ?? data.likes_given ?? 0);

    if (Number.isFinite(beforeVal)) {
      likesBefore = likesBefore === null ? beforeVal : Math.min(likesBefore, beforeVal);
    }
    if (Number.isFinite(afterVal)) {
      likesAfter = likesAfter === null ? afterVal : Math.max(likesAfter, afterVal);
    }
    if (Number.isFinite(givenVal) && givenVal > 0) {
      totalGiven += givenVal;
    }
    if (data.message || data.error) {
      lastMessage = String(data.message || data.error);
    }
  }

  return {
    ok: totalGiven > 0 || likesAfter !== null,
    nickname,
    likesBefore,
    likesGiven: totalGiven,
    likesAfter,
    message: lastMessage,
  };
}
