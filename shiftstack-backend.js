(() => {
  const SESSION_KEY = "shiftstack_backend_session_v1";
  let config = null;
  let pendingConfig, pendingRefresh;

  function readSession() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    } catch {
      return null;
    }
  }

  let visibleAccount = readSession()?.user?.id;
  function checkAccountChange() {
    const next = readSession()?.user?.id;
    if (next === visibleAccount) return;
    visibleAccount = next;
    window.dispatchEvent(new CustomEvent("shiftstack-account-changed"));
  }
  window.addEventListener?.("storage", event => {
    if (event.key === SESSION_KEY || event.key === null) checkAccountChange();
  });
  window.addEventListener?.("pageshow", checkAccountChange);

  function writeSession(session) {
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
    checkAccountChange();
  }

  async function loadConfig() {
    if (config) return config;
    if (!pendingConfig) pendingConfig = fetchConfig().finally(() => { pendingConfig = null; });
    return pendingConfig;
  }

  async function fetchConfig() {
    try {
      const response = await fetch("/api/shiftstack-backend-config", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.ready && data.url && data.publishableKey) {
        config = { url: data.url, key: data.publishableKey, contractorPayments: data.contractorPayments };
      }
    } catch {}
    return config;
  }

  async function authFetch(path, options = {}, accessToken = "") {
    await loadConfig();
    if (!config) throw new Error("ShiftStack backend is not configured yet.");
    const headers = {
      "apikey": config.key,
      "Content-Type": "application/json",
      ...(options.headers || {})
    };
    if (accessToken) headers.Authorization = "Bearer " + accessToken;
    return fetch(config.url + path, { ...options, headers });
  }

  async function refreshSessionIfNeeded() {
    if (!pendingRefresh) {
      const locks = window.navigator?.locks;
      const request = locks ? locks.request(SESSION_KEY, refreshOnce) : refreshOnce();
      pendingRefresh = request.finally(() => { pendingRefresh = null; });
    }
    return pendingRefresh;
  }

  async function refreshOnce() {
    let session = readSession();
    if (!session?.refresh_token) return session;

    const now = Math.floor(Date.now() / 1000);
    if (session.expires_at && Number(session.expires_at) - now > 60) return session;

    const response = await authFetch("/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      body: JSON.stringify({ refresh_token: session.refresh_token })
    });
    const data = await response.json().catch(() => ({}));
    // A response from a previous sign-in cannot overwrite a newer identity.
    if (readSession()?.refresh_token !== session.refresh_token) return null;
    if (!response.ok || !data.access_token) {
      if ([400,401,403].includes(response.status)) writeSession(null);
      return null;
    }
    session = {
      ...data,
      expires_at: now + Number(data.expires_in || 3600)
    };
    writeSession(session);
    return session;
  }

  async function signup({ email, password, displayName, role }) {
    const response = await authFetch("/auth/v1/signup", {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        data: { display_name: displayName || "", role: role || "worker" }
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.msg || data?.error_description || data?.message || "Could not create account.");
    if (data.access_token) {
      data.expires_at = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
      writeSession(data);
    }
    return data;
  }

  async function signin({ email, password }) {
    const response = await authFetch("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: JSON.stringify({ email, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      throw new Error(data?.error_description || data?.msg || data?.message || "Could not sign in.");
    }
    data.expires_at = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
    writeSession(data);
    return data;
  }

  async function signout() {
    const session = readSession();
    writeSession(null);
    if (session?.access_token) {
      try {
        await authFetch("/auth/v1/logout", { method: "POST", body: "{}" }, session.access_token);
      } catch {}
    }
  }

  async function rest(resource, options = {}) {
    const session = await refreshSessionIfNeeded();
    if (!session?.access_token) throw new Error("Sign in to use the live ShiftStack marketplace.");
    const headers = {
      "Prefer": options.prefer || "",
      ...(options.headers || {})
    };
    const response = await authFetch("/rest/v1/" + resource, {
      method: options.method || "GET",
      cache: options.cache,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }, session.access_token);
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = data?.message || data?.hint || data?.details || "ShiftStack backend request failed.";
      throw new Error(message);
    }
    return data;
  }

  async function getMyProfile() {
    const session = await refreshSessionIfNeeded();
    const id = session?.user?.id;
    if (!id) return null;
    const rows = await rest("profiles?id=eq." + encodeURIComponent(id) + "&select=*");
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function upsertProfile(profile) {
    const session = await refreshSessionIfNeeded();
    const id = session?.user?.id;
    if (!id) throw new Error("Sign in first.");
    const rows = await rest("profiles?on_conflict=id", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=representation",
      body: [{ id, ...profile }]
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function listPosts() {
    return rest("work_posts?select=*&status=neq.cancelled&order=created_at.desc&limit=100");
  }

  async function getPostStatus(id) {
    const rows = await rest("work_posts?id=eq." + encodeURIComponent(id) +
      "&select=id,status,owner_id,assigned_worker_id&limit=1", { cache: "no-store" });
    return rows?.[0] || null;
  }

  async function createPost(post) {
    const session = await refreshSessionIfNeeded();
    const ownerId = session?.user?.id;
    if (!ownerId) throw new Error("Sign in first.");
    const rows = await rest("work_posts", {
      method: "POST",
      prefer: "return=representation",
      body: [{ owner_id: ownerId, ...post }]
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function applyToPost({ postId, message, estimateAmount, kind }) {
    const session = await refreshSessionIfNeeded();
    const workerId = session?.user?.id;
    if (!workerId) throw new Error("Sign in first.");
    const rows = await rest("work_applications", {
      method: "POST",
      prefer: "return=representation",
      body: [{
        post_id: postId,
        worker_id: workerId,
        message,
        estimate_amount: estimateAmount ?? null,
        kind: kind || "application"
      }]
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function listMyApplications() {
    const session = await refreshSessionIfNeeded();
    const id = session?.user?.id;
    if (!id) return [];
    return rest(
      "work_applications?worker_id=eq." + encodeURIComponent(id) +
      "&select=*,work_posts(id,title,category,location,budget,pay_type,status,work_date,owner_id,assigned_worker_id)&order=created_at.desc"
    );
  }

  async function listMyPosts() {
    const session = await refreshSessionIfNeeded();
    const id = session?.user?.id;
    if (!id) return [];
    return rest("work_posts?owner_id=eq." + encodeURIComponent(id) + "&select=*&order=created_at.desc");
  }

  async function listApplicationsForPost(postId) {
    return rest(
      "work_applications?post_id=eq." + encodeURIComponent(postId) +
      "&select=*,profiles!work_applications_worker_profile_fkey(id,display_name,role,rating,review_count,base_location)&order=created_at.desc"
    );
  }


  async function decideApplication(applicationId, decision) {
    return rest("rpc/shiftstack_decide_application", {
      method: "POST",
      body: { p_application_id: applicationId, p_decision: decision }
    });
  }

  async function getConversation(postId, workerId) {
    const rows = await rest(
      "work_conversations?post_id=eq." + encodeURIComponent(postId) +
      "&worker_id=eq." + encodeURIComponent(workerId) +
      "&select=id,post_id,customer_id,worker_id,created_at&limit=1"
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function listMyConversations() {
    return rest("work_conversations?select=id,post_id,customer_id,worker_id,created_at,work_posts(title)&order=created_at.desc");
  }

  async function listMessages(conversationId) {
    const newest = await rest(
      "work_messages?conversation_id=eq." + encodeURIComponent(conversationId) +
      "&select=id,sender_id,body,created_at&order=created_at.desc,id.desc&limit=200",
      { cache: "no-store" }
    );
    return newest.reverse();
  }

  async function sendMessage(conversationId, body) {
    return rest("rpc/shiftstack_send_message", {
      method: "POST",
      body: { p_conversation_id: conversationId, p_body: body }
    });
  }

  window.ShiftStackBackend = {
    init: loadConfig,
    paymentMode: () => config?.contractorPayments || "off",
    isConfigured: () => !!config,
    session: readSession,
    accessToken: async () => (await refreshSessionIfNeeded())?.access_token || null,
    currentUser: () => readSession()?.user || null,
    signup,
    signin,
    signout,
    getMyProfile,
    upsertProfile,
    listPosts,
    getPostStatus,
    createPost,
    applyToPost,
    listMyApplications,
    listMyPosts,
    listApplicationsForPost,
    decideApplication,
    getConversation,
    listMyConversations,
    listMessages,
    sendMessage
  };

  loadConfig().then(() => {
    window.dispatchEvent(new CustomEvent("shiftstack-backend-ready", { detail: { configured: !!config } }));
  });
})();
