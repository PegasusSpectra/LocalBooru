// State
let currentPage = 1;
let currentQuery = "";
let currentRating = "any";
let currentPosts = [];
let totalPosts = 0;
let renderedCount = 0; // how many currentPosts are already in the DOM
let acIndex = -1;
let acDebounce = null;
let infiniteScroll = false;
let infiniteLoading = false;
let darkMode = false;
let uploadQueue = []; // For multi-file upload
let galleryLoaded = false; // Has the gallery ever completed a (re)load?
let loadSeq = 0; // increments per loadPosts() call; stale responses are dropped
let currentFavOnly = false; // ★ favorites-only filter (URL: ?fav=1)
let bulkMode = false; // gallery multi-select mode
const selectedPosts = new Set(); // post ids selected in bulk mode
let galleryFocusIdx = -1; // keyboard-focused tile index (-1 = none)
let currentSite = null; // source-site filter (URL: ?site=danbooru|local|...)

// Source-site metadata: chip letter + color class per board
const SITE_META = {
  e621: { label: "e621", chip: "e6", cls: "src-e621" },
  danbooru: { label: "Danbooru", chip: "D", cls: "src-danbooru" },
  safebooru: { label: "Safebooru", chip: "S", cls: "src-safebooru" },
  gelbooru: { label: "Gelbooru", chip: "G", cls: "src-gelbooru" },
  konachan: { label: "Konachan", chip: "K", cls: "src-konachan" },
  local: { label: "Local", chip: "L", cls: "src-local" },
};

// DOM refs
const galleryGrid = document.getElementById("gallery-grid");
const galleryStatus = document.getElementById("gallery-status");
const loadMoreBtn = document.getElementById("load-more-btn");
const galleryView = document.getElementById("gallery-view");
const postView = document.getElementById("post-view");
const postContent = document.getElementById("post-content");
const poolView = document.getElementById("pool-view");
const poolList = document.getElementById("pool-list");
const readerView = document.getElementById("reader-view");
const readerPages = document.getElementById("reader-pages");
const searchInput = document.getElementById("search-input");
const searchForm = document.getElementById("search-form");
const tagFilterBar = document.getElementById("tag-filter-bar");
const uploadModal = document.getElementById("upload-modal");
const dropZone = document.getElementById("drop-zone");
const fileInput = document.getElementById("file-input");
const uploadProgress = document.getElementById("upload-progress");
const acDropdown = document.getElementById("autocomplete-dropdown");

// ---- Router (History API) ----
// The whole app is one page; every view lives at a real URL:
//   /            gallery  (search state in ?q=<tags>&rating=<s|q|e|unknown>)
//   /post/<id>   post detail
//   /pools       pool list
//   /pool/<id>   pool reader (optional ?post=<postId> to scroll to that page)
// routeFromLocation() renders whatever the current URL says WITHOUT touching
// history; navigate() pushes a new history entry, then re-renders. popstate
// (back/forward buttons, mobile back gesture) just re-renders.

let navCount = 0; // number of entries pushed via navigate() (for navBack)
let readerScrollBound = false; // updateReaderProgress listeners added once

function navigate(url) {
  navCount++;
  withViewTransition(() => {
    history.pushState({}, "", url);
    routeFromLocation();
  });
}

// Smooth cross-fade between views where the browser supports it (Chrome/
// Edge/Safari). Falls back to an instant switch everywhere else, and stays
// out of the way for users who prefer reduced motion.
function withViewTransition(fn) {
  if (
    document.startViewTransition &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    document.startViewTransition(fn);
  } else {
    fn();
  }
}

function navBack(fallback) {
  // fallback is where to go when there's no in-app history to go back to
  // (direct load / refresh): '/pools' for the reader button, '/' elsewhere.
  if (navCount > 0) {
    navCount--;
    history.back();
  } else {
    navigate(fallback);
  }
}

// Canonical gallery URL for the current search state
function galleryUrl() {
  const params = new URLSearchParams();
  if (currentQuery) params.set("q", currentQuery);
  if (currentRating && currentRating !== "any") params.set("rating", currentRating);
  if (currentFavOnly) params.set("fav", "1");
  if (currentSite) params.set("site", currentSite);
  const qs = params.toString();
  return qs ? `/?${qs}` : "/";
}

function routeFromLocation() {
  updateMobileNavActive();
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(location.search);
  let m;
  if (path === "/") {
    renderGalleryRoute(params);
  } else if ((m = path.match(/^\/post\/(\d+)$/))) {
    renderPostRoute(Number(m[1]));
  } else if (path === "/pools") {
    renderPoolsRoute();
  } else if ((m = path.match(/^\/pool\/(\d+)$/))) {
    renderReaderRoute(Number(m[1]), params.get("post"));
  } else {
    // Unknown path (e.g. the /static/index.html the server redirects to):
    // keep the query string and normalize the URL back to the gallery root,
    // otherwise deep links like /?site=gelbooru lose their filters.
    const search = location.search;
    history.replaceState({}, "/" + search);
    renderGalleryRoute(new URLSearchParams(search));
  }
}

window.addEventListener("popstate", () => withViewTransition(routeFromLocation));

// Save the outgoing view's scroll position before switching views
function saveScrollForCurrentView() {
  if (galleryView.style.display !== "none") {
    scrollPositions.gallery = window.scrollY;
  } else if (postView.style.display !== "none") {
    scrollPositions.post = window.scrollY;
  } else if (poolView.style.display !== "none") {
    scrollPositions.pools = window.scrollY;
  } else if (readerView.style.display !== "none") {
    scrollPositions.reader = window.scrollY;
  }
}

function renderGalleryRoute(params) {
  saveScrollForCurrentView();

  const q = params.get("q") || "";
  let rating = params.get("rating");
  if (!["s", "q", "e", "unknown"].includes(rating)) rating = "any";

  // Only refetch when the query/rating/fav actually changed since the last
  // gallery load — popping back to the gallery must not refetch.
  const fav = params.get("fav") === "1";
  const site = SITE_META[params.get("site")] ? params.get("site") : null;
  const shouldReload =
    !galleryLoaded ||
    q !== currentQuery ||
    rating !== currentRating ||
    fav !== currentFavOnly ||
    site !== currentSite;

  if (q !== currentQuery) {
    currentQuery = q;
    searchInput.value = q;
  }
  if (rating !== currentRating) {
    currentRating = rating;
    document.querySelectorAll(".rating-btn[data-rating]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.rating === rating);
    });
  }
  currentFavOnly = fav;
  const favBtn = document.getElementById("fav-filter-btn");
  if (favBtn) favBtn.classList.toggle("active", fav);
  currentSite = site;
  updateSourceFilterBar();

  galleryView.style.display = "block";
  postView.style.display = "none";
  poolView.style.display = "none";
  readerView.style.display = "none";
  updateFabVisibility();

  if (shouldReload) loadPosts(1, true);

  // Restore scroll position
  requestAnimationFrame(() => {
    window.scrollTo(0, scrollPositions.gallery || 0);
  });
}

async function renderPostRoute(id) {
  saveScrollForCurrentView();
  try {
    const post = await api(`/api/posts/${id}`);
    currentPostId = post.id;
    currentPostData = post;
    renderPost(post);
    // Reset zoom state
    zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };
    setTimeout(setupZoomPan, 50); // Wait for DOM to render
    galleryView.style.display = "none";
    postView.style.display = "block";
    poolView.style.display = "none";
    readerView.style.display = "none";
    updateFabVisibility();
    window.scrollTo(0, 0);
    loadPostPools(post.id);
  } catch (e) {
    toast(`Failed to load post: ${e.message}`, "error");
  }
}

async function renderPoolsRoute() {
  saveScrollForCurrentView();

  galleryView.style.display = "none";
  postView.style.display = "none";
  readerView.style.display = "none";
  poolView.style.display = "block";
  updateFabVisibility();

  // Restore pools scroll position
  requestAnimationFrame(() => {
    window.scrollTo(0, scrollPositions.pools || 0);
  });

  poolList.innerHTML = "<p class='hint'>Loading pools...</p>";
  try {
    const data = await api("/api/pools");
    allPools = data.pools;
    renderPoolList(allPools);
  } catch (e) {
    poolList.innerHTML = `<p class="hint">Error: ${escHtml(e.message)}</p>`;
  }
}

// Renders the pool reader for poolId; if scrollToPostId (a post id from the
// ?post= param) is set, scroll straight to that post's page afterwards.
async function renderReaderRoute(poolId, scrollToPostId) {
  saveScrollForCurrentView();
  try {
    const data = await api(`/api/pools/${poolId}`);
    currentPoolPosts = data.posts;
    currentPoolId = poolId;
    const pool = data.pool;

    galleryView.style.display = "none";
    postView.style.display = "none";
    poolView.style.display = "none";
    readerView.style.display = "block";
    updateFabVisibility();
    window.scrollTo(0, 0);

    document.getElementById("reader-title").textContent =
      pool.name || `Pool #${pool.id}`;
    document.getElementById("reader-progress").textContent =
      `${currentPoolPosts.length} pages`;

    readerPages.innerHTML = "";
    if (!currentPoolPosts.length) {
      readerPages.innerHTML = "<p class='hint'>This pool has no imported pages.</p>";
      return;
    }

    currentPoolPosts.forEach((post, i) => {
      const page = document.createElement("div");
      page.className = "reader-page";
      page.id = `reader-page-${i}`;
      const num = document.createElement("div");
      num.className = "reader-page-num";
      num.textContent = `${i + 1} / ${currentPoolPosts.length}`;
      page.appendChild(num);

      if (isVideo(post)) {
        // Show thumbnail with a click-to-play video overlay
        const wrap = document.createElement("div");
        wrap.className = "reader-video-wrap";
        const img = document.createElement("img");
        img.loading = "lazy";
        img.src = `/api/thumbs/${post.hash}`;
        img.alt = post.filename;
        wrap.appendChild(img);
        const play = document.createElement("div");
        play.className = "reader-video-play";
        play.innerHTML = `<svg viewBox="0 0 24 24" width="48" height="48" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
        wrap.appendChild(play);
        wrap.onclick = () => {
          const video = document.createElement("video");
          video.src = `/api/images/${post.hash}`;
          video.controls = true;
          video.autoplay = true;
          video.playsInline = true;
          video.preload = "auto";
          wrap.replaceWith(video);
        };
        page.appendChild(wrap);
      } else {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.src = `/api/images/${post.hash}`;
        img.alt = post.filename;
        page.appendChild(img);
      }
      readerPages.appendChild(page);
    });

    // Update progress as the user scrolls (bind listeners only once)
    if (!readerScrollBound) {
      readerPages.addEventListener("scroll", updateReaderProgress);
      window.addEventListener("scroll", updateReaderProgress);
      readerScrollBound = true;
    }

    // Scroll to the post we jumped from, if ?post=<id> is present
    if (scrollToPostId != null && scrollToPostId !== "") {
      const targetId = Number(scrollToPostId);
      const idx = currentPoolPosts.findIndex((p) => p.id === targetId);
      if (idx >= 0) {
        const target = document.getElementById(`reader-page-${idx}`);
        if (target) target.scrollIntoView({ behavior: "smooth" });
      }
    }
    updateReaderProgress();
  } catch (e) {
    alert(`Failed to open pool: ${e.message}`);
  }
}

// Init
document.addEventListener("DOMContentLoaded", () => {
  routeFromLocation();
  setupDropZone();
  setupAutocomplete();
  setupRatingFilter();
  setupSourceFilterBar();
  setupKeyboardShortcuts();
  setupInfiniteScroll();
  restoreInfiniteScrollPref();
  restoreThemePreference();
  setupMobileNav();
  setupGlobalDrop();
  window.addEventListener("resize", () => {
    scheduleGalleryLayout();
    setupMobileNav();
  });
  checkImportStatus(); // Check if an import is already running
});

// API helpers
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...options.headers },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || "Request failed");
  }
  return res.json();
}

// fetch with a timeout (AbortController) so slow endpoints don't hang the UI
async function apiWithTimeout(path, timeoutMs, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await api(path, { ...options, signal: ctrl.signal });
  } catch (e) {
    if (e.name === "AbortError") throw new Error("Request timed out");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Gallery
async function loadPosts(page, reset = false) {
  // Every call gets a sequence number. If a newer load started while this one
  // was in flight (search, rating change, upload refresh...), its response is
  // stale and must not touch the grid — otherwise concurrent loads interleave
  // and corrupt renderedCount / duplicate or skip tiles.
  const seq = ++loadSeq;

  if (reset) {
    currentPage = 1;
    currentPosts = [];
    galleryGrid.innerHTML = "";
    renderedCount = 0;
  }

  galleryStatus.textContent = "Loading...";
  loadMoreBtn.style.display = "none";

  try {
    const params = new URLSearchParams({
      page: page.toString(),
      limit: "40",
    });
    if (currentQuery) params.set("query", currentQuery);
    if (currentRating && currentRating !== "any") params.set("rating", currentRating);
    if (currentFavOnly) params.set("fav", "1");
    if (currentSite) params.set("site", currentSite);

    if (reset) showSkeletonTiles();
    const data = await api(`/api/posts?${params}`);
    if (seq !== loadSeq) return; // a newer load superseded this one
    totalPosts = data.total;

    if (reset) {
      currentPosts = data.posts;
      galleryGrid.innerHTML = "";
      renderedCount = 0;
      galleryFocusIdx = -1;
    } else {
      currentPosts = currentPosts.concat(data.posts);
    }

    renderGallery();
    updateTagFilterBar();
    galleryLoaded = true;

    if (currentPosts.length < totalPosts) {
      loadMoreBtn.style.display = "block";
    }

    galleryStatus.textContent =
      currentPosts.length >= totalPosts
        ? `Showing all ${totalPosts} posts`
        : `${currentPosts.length} of ${totalPosts} posts`;
  } catch (e) {
    if (seq !== loadSeq) return;
    galleryStatus.textContent = `Error: ${e.message}`;
  }
}

function ratingClass(rating) {
  // The DB stores e621's single-letter ratings (s/q/e); older rows and the
  // upload path may use full words — accept both, case-insensitive.
  switch ((rating || "").trim().toLowerCase()) {
    case "s":
    case "g":
    case "safe":
      return "rating-safe";
    case "q":
    case "questionable":
      return "rating-mature";
    case "e":
    case "explicit":
    case "adult":
      return "rating-adult";
    default:
      return "rating-unknown";
  }
}

// Human-readable rating label for the post sidebar
function ratingLabel(rating) {
  return {
    "rating-safe": "Safe",
    "rating-mature": "Questionable",
    "rating-adult": "Explicit",
  }[ratingClass(rating)] || "Unknown";
}

function ratingBadge(rating) {
  const cls = ratingClass(rating);
  const label = { "rating-safe": "S", "rating-mature": "Q", "rating-adult": "E" }[cls] || "?";
  return `<span class="rating-badge ${cls}">${label}</span>`;
}

// Masonry layout: tiles are absolutely positioned into the shortest
// column, with heights reserved from each post's aspect ratio (the API
// already sends width/height) — so the grid never reflows as images load.
const GRID_GAP = 8;
let gridMinTileWidth = 220;

function gridColumnCount() {
  const width = galleryGrid.clientWidth || galleryGrid.parentElement.clientWidth;
  // Phones get smaller minimum tiles so the masonry shows 2 columns instead
  // of one giant column (the mobile CSS intends 2 columns; the absolute
  // positioning ignores grid-template-columns, so this decides it).
  const minTile = window.innerWidth <= 768 ? 150 : gridMinTileWidth;
  return Math.max(1, Math.floor((width + GRID_GAP) / (minTile + GRID_GAP)));
}

function layoutGallery() {
  const items = Array.from(galleryGrid.children);
  if (!items.length) return;
  const cols = gridColumnCount();
  const totalWidth = galleryGrid.clientWidth || galleryGrid.parentElement.clientWidth;
  const colWidth = (totalWidth - GRID_GAP * (cols - 1)) / cols;
  const colHeights = new Array(cols).fill(0);

  for (const item of items) {
    // Shortest column wins; ties go left-to-right
    let target = 0;
    for (let c = 1; c < cols; c++) {
      if (colHeights[c] < colHeights[target]) target = c;
    }
    const x = target * (colWidth + GRID_GAP);
    const ratio = parseFloat(item.dataset.ratio) || 0.75;
    const h = Math.round(colWidth / ratio);
    item.style.width = colWidth + "px";
    item.style.height = h + "px";
    item.style.transform = `translate(${Math.round(x)}px, ${Math.round(colHeights[target])}px)`;
    colHeights[target] += h + GRID_GAP;
  }
  galleryGrid.style.height = Math.max(...colHeights) - GRID_GAP + "px";
}

let gridLayoutRaf = null;
function scheduleGalleryLayout() {
  if (gridLayoutRaf) return;
  gridLayoutRaf = requestAnimationFrame(() => {
    gridLayoutRaf = null;
    layoutGallery();
  });
}

function renderGallery() {
  // Incremental: only append posts that aren't in the DOM yet, so Load More
  // doesn't re-append (and duplicate) everything already rendered.
  const fragment = document.createDocumentFragment();
  for (let i = renderedCount; i < currentPosts.length; i++) {
    const post = currentPosts[i];
    const item = document.createElement("div");
    item.className = "gallery-item";
    item.dataset.postId = post.id;
    item.onclick = (e) => {
      if (bulkMode) {
        togglePostSelection(post.id, item);
      } else {
        viewPost(post.id);
      }
    };
    // Right-click → quick actions menu
    item.oncontextmenu = (e) => showTileContextMenu(e, post);
    // Aspect ratio (w/h) for height reservation; default ~4:3 portrait-ish
    const w = post.width || 0;
    const h = post.height || 0;
    item.dataset.ratio = w > 0 && h > 0 ? (w / h).toFixed(4) : "0.75";

    const media = document.createElement("img");
    media.loading = "lazy";
    media.src = `/api/thumbs/${post.hash}`;
    media.alt = post.filename;
    media.onerror = () => {
      media.src = `/api/images/${post.hash}`;
    };
    if (isVideo(post)) {
      // Videos show their thumbnail; play the video on hover in a floating preview.
      // Touch devices have no hover — tapping should open the post, not spawn
      // a stuck muted video.
      const canHover = window.matchMedia("(hover: hover)").matches;
      let hoverVideo = null;
      item.onmouseenter = () => {
        if (hoverVideo || !canHover) return;
        hoverVideo = document.createElement("video");
        hoverVideo.className = "item-hover-video";
        hoverVideo.muted = true;
        hoverVideo.loop = true;
        hoverVideo.playsInline = true;
        hoverVideo.preload = "auto";
        hoverVideo.src = `/api/images/${post.hash}`;
        item.appendChild(hoverVideo);
        hoverVideo.play().catch(() => {});
      };
      item.onmouseleave = () => {
        if (hoverVideo) {
          hoverVideo.pause();
          hoverVideo.remove();
          hoverVideo = null;
        }
      };
    }

    // e621-style permanent bottom bar: stats left, rating chip right
    const bar = document.createElement("div");
    bar.className = "item-bar";

    const stats = document.createElement("span");
    stats.className = "item-bar-stats";
    if (isVideo(post)) {
      const ext = (post.filename.split(".").pop() || "").toUpperCase();
      stats.innerHTML =
        `<span class="item-type-chip">${escHtml(ext)}</span>` +
        `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>`;
    } else if (post.score > 0) {
      stats.innerHTML =
        `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>` +
        `<span>${post.score}</span>`;
    }

    const chip = document.createElement("span");
    const cls = ratingClass(post.rating);
    const letter = { "rating-safe": "S", "rating-mature": "Q", "rating-adult": "E" }[cls] || "?";
    chip.className = `item-rating-chip ${cls}`;
    chip.textContent = letter;

    // Right group: source-site badge + rating chip
    const right = document.createElement("span");
    right.className = "item-bar-right";
    const meta = SITE_META[post.source_site];
    if (meta) {
      const src = document.createElement("span");
      src.className = `item-source-chip ${meta.cls}`;
      src.textContent = meta.chip;
      src.title = "Source: " + meta.label;
      right.appendChild(src);
    }
    right.appendChild(chip);

    bar.appendChild(stats);
    bar.appendChild(right);
    item.appendChild(bar);
    item.title = `#${post.id} — ${post.tags.slice(0, 8).map((t) => t.name).join(", ")}`;

    // ★ badge for favorited posts (always visible, top-left)
    if (post.favorite) {
      const star = document.createElement("span");
      star.className = "item-fav-badge";
      star.textContent = "★";
      star.title = "Favorited";
      item.appendChild(star);
    }

    item.appendChild(media);
    fragment.appendChild(item);
  }
  renderedCount = currentPosts.length;
  galleryGrid.appendChild(fragment);
  layoutGallery();
}

function loadMore() {
  currentPage++;
  return loadPosts(currentPage);
}

// Zoom and pan for post detail images (mouse + touch)
let zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };

function clampZoom(s) {
  return Math.max(0.5, Math.min(5, s));
}

function zoomBy(factor) {
  zoomState.scale = clampZoom(zoomState.scale * factor);
  const img = document.getElementById("zoomable-img");
  if (img) updateZoomTransform(img);
}

function resetZoom() {
  zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };
  const img = document.getElementById("zoomable-img");
  if (img) updateZoomTransform(img);
}

function setupZoomPan() {
  const wrap = document.getElementById("zoomable-wrap");
  const img = document.getElementById("zoomable-img");
  if (!wrap || !img) return;

  // Prevent native image drag
  img.addEventListener("dragstart", (e) => e.preventDefault());

  // Scroll to zoom
  wrap.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? 0.9 : 1.1;
      zoomState.scale = clampZoom(zoomState.scale * delta);
      updateZoomTransform(img);
    },
    { passive: false },
  );

  // Drag to pan (mouse)
  wrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest(".zoom-controls")) return;
    e.preventDefault();
    zoomState.isDragging = true;
    zoomState.moved = false;
    zoomState.startX = e.clientX - zoomState.x;
    zoomState.startY = e.clientY - zoomState.y;
    img.style.cursor = "grabbing";
  });

  wrap.addEventListener("mousemove", (e) => {
    if (!zoomState.isDragging) return;
    e.preventDefault();
    zoomState.moved = true;
    zoomState.x = e.clientX - zoomState.startX;
    zoomState.y = e.clientY - zoomState.startY;
    updateZoomTransform(img);
  });

  const endDrag = () => {
    zoomState.isDragging = false;
    img.style.cursor = zoomState.scale > 1 ? "grab" : "zoom-in";
  };
  wrap.addEventListener("mouseup", endDrag);
  wrap.addEventListener("mouseleave", endDrag);

  // Double-click / double-tap to reset. The click-to-fullscreen below is
  // delayed so a double tap cancels it instead of opening the viewer.
  let fsClickTimer = null;
  wrap.addEventListener("dblclick", (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearTimeout(fsClickTimer);
    resetZoom();
  });

  // Tap/click the image (unzoomed, no drag) → fullscreen viewer
  img.addEventListener("click", () => {
    if (zoomState.moved || zoomState.scale > 1) return;
    clearTimeout(fsClickTimer);
    fsClickTimer = setTimeout(() => {
      if (currentPostId) openFullscreen(currentPostId);
    }, 260);
  });

  // ---- Touch: pinch to zoom, one-finger pan when zoomed, double-tap reset ----
  let pinchStart = null; // { dist, scale }
  let lastTap = 0;
  const touchDist = (e) => {
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    return Math.hypot(dx, dy);
  };

  wrap.addEventListener("touchstart", (e) => {
    if (e.target.closest(".zoom-controls")) return;
    zoomState.moved = false;
    if (e.touches.length === 2) {
      pinchStart = { dist: touchDist(e), scale: zoomState.scale };
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        lastTap = 0;
        resetZoom(); // double-tap resets
      } else {
        lastTap = now;
        if (zoomState.scale > 1) {
          zoomState.isDragging = true;
          zoomState.startX = e.touches[0].clientX - zoomState.x;
          zoomState.startY = e.touches[0].clientY - zoomState.y;
        }
      }
    }
  });

  wrap.addEventListener(
    "touchmove",
    (e) => {
      if (pinchStart && e.touches.length === 2) {
        e.preventDefault();
        const d = touchDist(e);
        if (pinchStart.dist > 0) {
          zoomState.scale = clampZoom(pinchStart.scale * (d / pinchStart.dist));
          updateZoomTransform(img);
        }
      } else if (zoomState.isDragging && e.touches.length === 1) {
        e.preventDefault();
        zoomState.moved = true;
        zoomState.x = e.touches[0].clientX - zoomState.startX;
        zoomState.y = e.touches[0].clientY - zoomState.startY;
        updateZoomTransform(img);
      }
    },
    { passive: false },
  );

  wrap.addEventListener("touchend", (e) => {
    if (e.touches.length < 2) pinchStart = null;
    if (e.touches.length === 0) zoomState.isDragging = false;
  });
}

function updateZoomTransform(img) {
  img.style.transform = `translate(${zoomState.x}px, ${zoomState.y}px) scale(${zoomState.scale})`;
  const zoomed = zoomState.scale > 1.001;
  img.classList.toggle("zoomed", zoomed);
  img.style.cursor = zoomed ? "grab" : "zoom-in";
  // While zoomed, one-finger drags must pan the image instead of scrolling
  // the page — touch-action:none does that (see style.css).
  const wrap = img.parentElement;
  if (wrap) wrap.classList.toggle("pan-mode", zoomed);
  const pct = document.getElementById("zoom-pct");
  if (pct) pct.textContent = Math.round(zoomState.scale * 100) + "%";
}

// Fullscreen viewer — the image fits the window exactly, aspect preserved,
// never stretched or cropped. Click or Esc exits.
function openFullscreen(postId) {
  // The post may not be in currentPosts (deep link / reload straight onto
  // /post/<id>, or a random post) — fall back to the open detail post.
  const post =
    currentPosts.find((p) => p.id === postId) ||
    (currentPostData && currentPostData.id === postId ? currentPostData : null);
  if (!post) return;
  closeFullscreen();

  const viewer = document.createElement("div");
  viewer.id = "fullscreen-viewer";
  viewer.className = "fullscreen-viewer";
  // Images get scale-aware click handling in setupViewerZoom(); videos just
  // close on any click.
  if (isVideo(post)) viewer.onclick = closeFullscreen;

  if (isVideo(post)) {
    const video = document.createElement("video");
    video.src = `/api/images/${post.hash}`;
    video.controls = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.onclick = (e) => e.stopPropagation();
    viewer.appendChild(video);
  } else {
    const img = document.createElement("img");
    img.src = `/api/images/${post.hash}`;
    img.alt = post.filename;
    viewer.appendChild(img);
  }

  const hint = document.createElement("div");
  hint.className = "fullscreen-hint";
  hint.textContent = isVideo(post)
    ? "Esc to exit"
    : "Scroll / pinch to zoom • drag to pan • double-tap resets";
  viewer.appendChild(hint);

  const closeBtn = document.createElement("button");
  closeBtn.className = "fs-close";
  closeBtn.innerHTML = "&times;";
  closeBtn.title = "Close (Esc)";
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    closeFullscreen();
  };
  viewer.appendChild(closeBtn);

  // Zoom/pan inside the viewer (works with mouse wheel, drag and touch).
  if (!isVideo(post)) setupViewerZoom(viewer);

  document.body.appendChild(viewer);
  document.body.style.overflow = "hidden";
}

function setupViewerZoom(viewer) {
  const media = viewer.querySelector("img");
  if (!media) return;
  let st = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };
  let pinch = null;
  let lastTap = 0;

  const apply = () => {
    media.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.scale})`;
  };
  const reset = () => {
    st = { scale: 1, x: 0, y: 0, dragging: false, sx: 0, sy: 0 };
    apply();
  };
  const dist = (e) =>
    Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY,
    );

  viewer.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      st.scale = Math.max(0.5, Math.min(8, st.scale * (e.deltaY > 0 ? 0.9 : 1.1)));
      apply();
    },
    { passive: false },
  );

  viewer.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest(".fs-close")) return;
    st.dragging = true;
    st.sx = e.clientX - st.x;
    st.sy = e.clientY - st.y;
  });
  viewer.addEventListener("mousemove", (e) => {
    if (!st.dragging) return;
    st.x = e.clientX - st.sx;
    st.y = e.clientY - st.sy;
    apply();
  });
  const endViewerDrag = () => {
    st.dragging = false;
  };
  viewer.addEventListener("mouseup", endViewerDrag);
  viewer.addEventListener("mouseleave", endViewerDrag);

  viewer.addEventListener("touchstart", (e) => {
    if (e.target.closest(".fs-close")) return;
    if (e.touches.length === 2) {
      pinch = { dist: dist(e), scale: st.scale };
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        lastTap = 0;
        reset();
      } else {
        lastTap = now;
        st.dragging = true;
        st.sx = e.touches[0].clientX - st.x;
        st.sy = e.touches[0].clientY - st.y;
      }
    }
  });
  viewer.addEventListener(
    "touchmove",
    (e) => {
      if (pinch && e.touches.length === 2) {
        e.preventDefault();
        st.scale = Math.max(0.5, Math.min(8, pinch.scale * (dist(e) / pinch.dist)));
        apply();
      } else if (st.dragging && e.touches.length === 1) {
        e.preventDefault();
        st.x = e.touches[0].clientX - st.sx;
        st.y = e.touches[0].clientY - st.sy;
        apply();
      }
    },
    { passive: false },
  );
  viewer.addEventListener("touchend", (e) => {
    if (e.touches.length < 2) pinch = null;
    if (e.touches.length === 0) st.dragging = false;
  });

  // Click closes only while unzoomed, so panning never exits by accident.
  viewer.addEventListener("click", (e) => {
    if (e.target.closest(".fs-close")) return;
    if (st.scale <= 1.001) closeFullscreen();
  });
}

function closeFullscreen() {
  const viewer = document.getElementById("fullscreen-viewer");
  if (viewer) viewer.remove();
  document.body.style.overflow = "";
}

// Post detail
let currentPostId = null;
let currentPostData = null; // full post object of the open detail view

function viewPost(id) {
  navigate("/post/" + id);
}

// Pool jump buttons — one per pool the post belongs to, titled with the pool name
async function loadPostPools(postId) {
  const el = document.getElementById("post-pools");
  if (!el) return;
  el.innerHTML = "";
  try {
    const data = await api(`/api/posts/${postId}/pools`);
    if (!data.pools.length) return;
    const label = document.createElement("div");
    label.className = "post-pools-label";
    label.textContent = "In pool" + (data.pools.length > 1 ? "s" : "");
    el.appendChild(label);
    for (const pool of data.pools) {
      const btn = document.createElement("button");
      btn.className = "pool-jump-btn";
      btn.textContent = pool.name || `Pool #${pool.id}`;
      btn.title = `Jump to ${pool.name || "pool #" + pool.id} in the reader`;
      btn.onclick = () => jumpToPool(pool.id, postId);
      el.appendChild(btn);
    }
  } catch (_) {
    // pool info is optional — stay silent on failure
  }
}

// Open a pool in the reader and scroll straight to this post's page
function jumpToPool(poolId, postId) {
  navigate(`/pool/${poolId}?post=${postId}`);
}

function renderPost(post) {
  // Separate artist tags from other tags. Primary signal is e621's official
  // category (tags.category === "artist", written by scripts/fetch_artist_tags.py);
  // name heuristics remain as a fallback for tags that are not classified yet.
  const isArtistTag = (tag) => {
    if (tag.category === "artist") return true;
    const name = tag.name.toLowerCase();
    return name.includes("artist") || name.endsWith("_(artist)");
  };

  // Click a tag = search for it; right-click = exclude it from the search.
  const tagChip = (t, extraCls) => {
    const name = escHtml(t.name);
    return `<span class="tag-item ${extraCls || ""}" title="Click: search · Right-click: exclude · ×: remove from post" onclick="searchTag('${name}')" oncontextmenu="excludeTag(event, '${name}')">${escHtml(t.name)}${t.confidence ? `<span class="confidence">${(t.confidence * 100).toFixed(0)}%</span>` : ""}<span class="tag-remove" title="Remove tag from this post" onclick="event.stopPropagation(); removeTagFromPost('${name}')">&times;</span></span>`;
  };

  const artistTags = post.tags.filter(isArtistTag).map((t) => tagChip(t, "artist")).join("");
  const otherTags = post.tags.filter((t) => !isArtistTag(t)).map((t) => tagChip(t)).join("");

  postContent.innerHTML = `
    <div class="post-image-container">
      ${isVideo(post) ? `<video src="/api/images/${escHtml(post.hash)}" controls autoplay loop muted playsinline></video>` : `<div class="zoomable-wrap" id="zoomable-wrap">
        <img src="/api/images/${escHtml(post.hash)}" alt="${escHtml(post.filename)}" id="zoomable-img" title="Scroll to zoom • Drag to pan • Tap for fullscreen">
        <div class="zoom-controls">
          <button class="zoom-btn" onclick="event.stopPropagation(); zoomBy(1 / 1.25)" title="Zoom out">−</button>
          <span class="zoom-pct" id="zoom-pct">100%</span>
          <button class="zoom-btn" onclick="event.stopPropagation(); zoomBy(1.25)" title="Zoom in">+</button>
          <button class="zoom-btn" onclick="event.stopPropagation(); resetZoom()" title="Reset zoom">⟲</button>
          <button class="zoom-btn" onclick="event.stopPropagation(); openFullscreen(${post.id})" title="Fullscreen">⛶</button>
        </div>
      </div>`}
    </div>
    <div class="post-sidebar">
      <div class="post-meta">
        <h3>Info</h3>
        <div class="info-grid">
          <div class="info-item">
            <span class="info-label">ID</span>
            <span class="info-value mono">#${post.id}</span>
          </div>
          <div class="info-item">
            <span class="info-label">File</span>
            <span class="info-value">${escHtml(post.filename)}</span>
          </div>
          <div class="info-item">
            <span class="info-label">Size</span>
            <span class="info-value mono">${post.width || "?"}×${post.height || "?"}</span>
          </div>
          <div class="info-item">
            <span class="info-label">Filesize</span>
            <span class="info-value mono">${formatBytes(post.filesize)}</span>
          </div>
          <div class="info-item info-item-full" id="post-duplicates" style="display: none"></div>
          <div class="info-item">
            <span class="info-label">Rating</span>
            <span class="info-value">${ratingBadge(post.rating)} ${ratingLabel(post.rating)}</span>
          </div>
          ${isVideo(post) ? `<div class="info-item info-item-full">
            <span class="info-label">Media</span>
            <span class="info-value video-warning">▶ Video — contains audio</span>
          </div>` : ""}
          <div class="info-item info-item-full">
            <span class="info-label">Source</span>
            <span class="info-value">${post.source ? `<a href="${escHtml(post.source)}" target="_blank" rel="noopener" class="source-link">${escHtml(post.source)}</a>` : "—"}</span>
          </div>
          ${post.e621_id ? `<div class="info-item info-item-full">
            <span class="info-label">e621</span>
            <span class="info-value"><a href="https://e621.net/posts/${post.e621_id}" target="_blank" rel="noopener" class="e621-link">Post #${post.e621_id} →</a></span>
          </div>` : ""}
          ${SITE_META[post.source_site] ? `<div class="info-item info-item-full">
            <span class="info-label">Source site</span>
            <span class="info-value">${SITE_META[post.source_site].label}</span>
          </div>` : ""}
          ${artistTags ? `<div class="info-item info-item-full">
            <span class="info-label">Artist</span>
            <span class="info-value"><div class="tag-list">${artistTags}</div></span>
          </div>` : ""}
          <div class="info-item info-item-full">
            <span class="info-label">Created</span>
            <span class="info-value mono">${escHtml(post.created_at)}</span>
          </div>
        </div>
        <div class="info-actions">
          <button class="action-btn" onclick="navPost(-1)" title="Previous post (↑)">← Prev</button>
          <button class="action-btn" onclick="openFullscreen(${post.id})">⛶ Fullscreen</button>
          <button class="action-btn" onclick="navPost(1)" title="Next post (↓)">Next →</button>
        </div>
        <div class="info-actions">
          <button class="action-btn" onclick="copyTags()">⧉ Copy tags</button>
          <a class="action-btn" href="/api/images/${escHtml(post.hash)}" download="${escHtml(post.filename)}">⬇ Download</a>
          <button class="action-btn fav-toggle-btn ${post.favorite ? "active" : ""}" id="fav-toggle-btn" onclick="toggleFavoritePost()" title="Star this post (keyboard: no shortcut needed — it's right here)">${post.favorite ? "★ Favorited" : "☆ Favorite"}</button>
        </div>
        <div id="post-pools" class="post-pools"></div>
        <button class="delete-btn" onclick="deletePost(${post.id})">Delete Post</button>
      </div>
      <div class="post-tags">
        <h3>Tags (${post.tags.length})</h3>
        <div class="tag-list">${otherTags || "<em>No tags</em>"}</div>
        <input
          type="text"
          id="tag-add-input"
          class="tag-add-input"
          placeholder="+ Add tag, press Enter"
          autocomplete="off"
          onkeydown="handleTagAddKey(event)"
        />
      </div>
      <div class="post-related">
        <h3>Related Posts</h3>
        <div id="related-grid" class="related-grid"><em class="hint">Loading...</em></div>
      </div>
    </div>
  `;

  // Load related posts based on first few tags
  loadRelatedPosts(post);
  // Check for likely duplicate files (same dimensions + filesize)
  loadDuplicates(post.id);
}

// Popular-tag list (cached): used to rank a post's own tags by how many other
// posts share them, so "related" queries actually match something.
let popularTagsCache = null;
async function getPopularTags() {
  if (popularTagsCache) return popularTagsCache;
  try {
    const data = await api("/api/tags?limit=80&order=count");
    popularTagsCache = data.tags.map((t) => t.name);
  } catch (_) {
    popularTagsCache = [];
  }
  return popularTagsCache;
}

async function loadRelatedPosts(post) {
  const grid = document.getElementById("related-grid");
  if (!grid) return;
  if (post.tags.length === 0) {
    grid.innerHTML = "<em class='hint'>No tags to find related posts</em>";
    return;
  }

  try {
    // The backend ANDs multi-tag queries, so querying three arbitrary tags
    // usually matches only the post itself. Instead pick this post's most
    // popular tags (most other posts share them) and query with those.
    const popular = await getPopularTags();
    const ranked = post.tags
      .map((t) => ({ name: t.name, rank: popular.indexOf(t.name) }))
      .filter((x) => x.rank !== -1)
      .sort((a, b) => a.rank - b.rank);
    let names = ranked.slice(0, 2).map((x) => x.name);
    if (!names.length) names = [post.tags[0].name];

    let data = await api(`/api/posts?query=${encodeURIComponent(names.join(" "))}&limit=9`);
    let related = data.posts.filter((p) => p.id !== post.id);

    // Too narrow? Fall back to the single most popular tag.
    if (related.length < 2 && names.length > 1) {
      data = await api(`/api/posts?query=${encodeURIComponent(names[0])}&limit=9`);
      related = data.posts.filter((p) => p.id !== post.id);
    }
    related = related.slice(0, 8);

    if (related.length === 0) {
      grid.innerHTML = "<em class='hint'>No related posts found</em>";
      return;
    }

    grid.innerHTML = related.map(p => `
      <div class="related-item" onclick="viewPost(${p.id})" title="${escHtml(p.filename)}">
        <img src="/api/thumbs/${escHtml(p.hash)}" alt="${escHtml(p.filename)}" loading="lazy">
      </div>
    `).join("");
  } catch (e) {
    grid.innerHTML = "<em class='hint'>Failed to load related posts</em>";
  }
}

async function deletePost(id) {
  if (!confirm("Delete this post? This cannot be undone.")) return;
  try {
    await api(`/api/posts/${id}`, { method: "DELETE" });
    toast(`Deleted post #${id}`, "success");
    goHome();
    loadPosts(1, true);
  } catch (e) {
    toast(`Failed to delete: ${e.message}`, "error");
  }
}

// Search
function isGalleryRoute() {
  return (location.pathname.replace(/\/+$/, "") || "/") === "/";
}

function handleSearch(e) {
  e.preventDefault();
  doSearch(searchInput.value.trim());
}

// Central search entry point. Works from any view: on the gallery it swaps the
// query in place (replaceState), from post/pool views it navigates to the
// gallery route so the results are actually visible.
function doSearch(q) {
  currentQuery = q;
  searchInput.value = q;
  hideAutocomplete();
  if (isGalleryRoute()) {
    history.replaceState({}, "", galleryUrl());
    loadPosts(1, true);
  } else {
    navigate(galleryUrl()); // renderGalleryRoute() loads because q changed
  }
}

function searchTag(tag) {
  doSearch(tag);
}

// Right-click a tag chip: search with the tag excluded (-tag)
function excludeTag(event, name) {
  event.preventDefault();
  const base = currentQuery.split(/\s+/).filter((t) => t && !t.startsWith("-" + name));
  doSearch([...base, "-" + name].join(" ").trim());
}

// Copy all tag names of the open post (space-separated)
async function copyTags() {
  if (!currentPostData) return;
  const text = currentPostData.tags.map((t) => t.name).join(" ");
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    // clipboard API needs a secure context; fall back for plain-http LAN use
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const btn = [...document.querySelectorAll(".action-btn")].find((b) =>
    b.textContent.includes("Copy tags"),
  );
  if (btn) {
    const old = btn.textContent;
    btn.textContent = "✓ Copied!";
    setTimeout(() => (btn.textContent = old), 1200);
  }
}

// Tag filter bar
function updateTagFilterBar() {
  // Show popular tags as filter pills
  api("/api/tags?limit=20&order=count")
    .then((data) => {
      tagFilterBar.innerHTML = data.tags
        .slice(0, 15)
        .map(
          (t) =>
            `<span class="tag-pill" onclick="searchTag('${escHtml(t.name)}')">${escHtml(t.name)} <span class="count">${t.count}</span></span>`,
        )
        .join("");
    })
    .catch(() => {});
}

// Navigation
let scrollPositions = {};

function goHome() {
  if (location.pathname.replace(/\/+$/, "") !== "/") {
    navigate(galleryUrl());
    return;
  }
  // Already on a gallery URL: just re-show the gallery and restore scroll.
  saveScrollForCurrentView();

  galleryView.style.display = "block";
  postView.style.display = "none";
  poolView.style.display = "none";
  readerView.style.display = "none";

  // Restore scroll position
  requestAnimationFrame(() => {
    window.scrollTo(0, scrollPositions.gallery || 0);
  });
}

async function goRandom() {
  try {
    const post = await api("/api/posts/random");
    viewPost(post.id);
  } catch (e) {
    toast("No posts available", "error");
  }
}

// Upload
function showUploadModal() {
  uploadModal.style.display = "flex";
  uploadProgress.innerHTML = "";
}

function hideUploadModal() {
  uploadModal.style.display = "none";
}

function setupDropZone() {
  dropZone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => handleFiles(e.target.files));

  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("dragover");
  });
  dropZone.addEventListener("dragleave", () => {
    dropZone.classList.remove("dragover");
  });
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("dragover");
    handleFiles(e.dataTransfer.files);
  });
}

// Drag & drop anywhere on the page uploads (the modal's own drop zone still
// works; window-level drops are ignored when they land inside it so files
// aren't uploaded twice).
function setupGlobalDrop() {
  const overlay = document.getElementById("drag-overlay");
  let depth = 0;

  const hasFiles = (e) =>
    e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");

  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth++;
    overlay.style.display = "flex";
  });

  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault(); // required to allow dropping
  });

  window.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.style.display = "none";
  });

  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.style.display = "none";
    if (e.target.closest && e.target.closest("#drop-zone")) return; // modal handled it
    const files = e.dataTransfer.files;
    if (files && files.length) {
      showUploadModal();
      handleFiles(files);
    }
  });
}

async function handleFiles(files) {
  const images = Array.from(files).filter((f) => f.type.startsWith("image/"));
  for (const file of images) {
    await uploadFile(file);
  }
  // One gallery refresh after the whole batch, not one per file — per-file
  // reloads used to run concurrently and race each other.
  if (images.length) {
    loadPosts(1, true);
    updateTagFilterBar();
  }
}

// Upload a single file with real progress via XHR (fetch can't report it).
function uploadFile(file) {
  return new Promise((resolve) => {
    const item = document.createElement("div");
    item.className = "upload-item";
    item.innerHTML = `
      <span>${escHtml(file.name)}</span>
      <div class="progress-bar"><div class="progress-fill" style="width:0%"></div></div>
      <span class="status">Uploading...</span>
    `;
    uploadProgress.prepend(item);

    const fill = item.querySelector(".progress-fill");
    const status = item.querySelector(".status");

    const formData = new FormData();
    formData.append("file", file);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/posts");
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((100 * e.loaded) / e.total);
      fill.style.width = pct + "%";
      status.textContent = `Uploading… ${pct}%`;
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        fill.style.width = "100%";
        status.textContent = "Done";
        status.className = "status done";
      } else {
        let msg = `Upload failed (${xhr.status})`;
        try {
          msg = JSON.parse(xhr.responseText).error || msg;
        } catch (_) {}
        fill.style.width = "100%";
        fill.style.background = "var(--danger)";
        status.textContent = msg;
        status.className = "status error";
      }
      resolve();
    };
    xhr.onerror = () => {
      fill.style.width = "100%";
      fill.style.background = "var(--danger)";
      status.textContent = "Network error";
      status.className = "status error";
      resolve();
    };
    xhr.send(formData);
  });
}

// Autocomplete
function setupAutocomplete() {
  searchInput.addEventListener("input", () => {
    clearTimeout(acDebounce);
    acDebounce = setTimeout(() => {
      const val = searchInput.value.trim();
      if (val.length >= 1) {
        fetchAutocomplete(val);
      } else {
        hideAutocomplete();
      }
    }, 200);
  });

  searchInput.addEventListener("keydown", (e) => {
    const items = acDropdown.querySelectorAll(".ac-item");
    if (e.key === "ArrowDown") {
      e.preventDefault();
      acIndex = Math.min(acIndex + 1, items.length - 1);
      updateAcHighlight(items);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      acIndex = Math.max(acIndex - 1, -1);
      updateAcHighlight(items);
    } else if (e.key === "Enter" && acIndex >= 0 && items[acIndex]) {
      e.preventDefault();
      items[acIndex].click();
    } else if (e.key === "Escape") {
      hideAutocomplete();
    }
  });

  document.addEventListener("click", (e) => {
    if (!acDropdown.contains(e.target) && e.target !== searchInput) {
      hideAutocomplete();
    }
  });
}

async function fetchAutocomplete(query) {
  try {
    const data = await api(
      `/api/tags/autocomplete?q=${encodeURIComponent(query)}&limit=8`,
    );
    if (data.tags.length === 0) {
      hideAutocomplete();
      return;
    }

    acIndex = -1;
    acDropdown.innerHTML = data.tags
      .map(
        (t) =>
          `<div class="ac-item" onclick="selectAcTag('${escHtml(t.name)}')">${escHtml(t.name)} <span class="ac-count">${t.count}</span></div>`,
      )
      .join("");

    // Position below search input
    const rect = searchInput.getBoundingClientRect();
    acDropdown.style.left = rect.left + "px";
    acDropdown.style.top = rect.bottom + 4 + "px";
    acDropdown.style.width = rect.width + "px";
    acDropdown.style.display = "block";
  } catch (e) {
    hideAutocomplete();
  }
}

function selectAcTag(name) {
  searchInput.value = name;
  hideAutocomplete();
  handleSearch(new Event("submit"));
}

function updateAcHighlight(items) {
  items.forEach((el, i) => {
    el.classList.toggle("active", i === acIndex);
  });
}

function hideAutocomplete() {
  acDropdown.style.display = "none";
  acIndex = -1;
}

// Infinite scroll
function setupInfiniteScroll() {
  window.addEventListener("scroll", () => {
    if (!infiniteScroll || infiniteLoading) return;
    if (galleryView.style.display === "none") return;
    // Trigger when within 600px of the bottom
    const nearBottom =
      window.innerHeight + window.scrollY >=
      document.documentElement.scrollHeight - 600;
    if (nearBottom && currentPosts.length < totalPosts) {
      infiniteLoading = true;
      loadMore().finally(() => {
        infiniteLoading = false;
      });
    }
  });
}

function toggleInfiniteScroll(cb) {
  infiniteScroll = cb.checked;
  localStorage.setItem("infiniteScroll", cb.checked ? "1" : "0");
  if (infiniteScroll && currentPosts.length < totalPosts) {
    // Immediately load one more page if user just enabled it and is near bottom
    const nearBottom =
      window.innerHeight + window.scrollY >=
      document.documentElement.scrollHeight - 800;
    if (nearBottom) {
      infiniteLoading = true;
      loadMore().finally(() => {
        infiniteLoading = false;
      });
    }
  }
}

function restoreInfiniteScrollPref() {
  const saved = localStorage.getItem("infiniteScroll");
  if (saved === "1") {
    const cb = document.getElementById("infinite-scroll-toggle");
    if (cb) {
      cb.checked = true;
      infiniteScroll = true;
    }
  }
}

// Rating filter
// NOTE: only buttons with data-rating are rating buttons — the ★ Favorites
// toggle shares the .rating-btn class for styling but owns its own onclick.
function setupRatingFilter() {
  document.querySelectorAll(".rating-btn[data-rating]").forEach((btn) => {
    btn.onclick = () => setRatingFilter(btn.dataset.rating);
  });
}

function setRatingFilter(rating) {
  if (currentRating === rating) return;
  currentRating = rating;
  document.querySelectorAll(".rating-btn[data-rating]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.rating === rating);
  });
  // Keep the URL in sync without spamming history (replaceState, not pushState)
  history.replaceState({}, "", galleryUrl());
  goHome();
  loadPosts(1, true);
}

// Keyboard shortcuts (skipped while typing in inputs)
function setupKeyboardShortcuts() {
  document.addEventListener("keydown", (e) => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || e.target.isContentEditable) {
      return; // let the autocomplete handler own keys while typing
    }
    // Ctrl/Cmd+K opens the command palette from anywhere (even in inputs)
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      toggleCmdPalette();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const inGallery = galleryView.style.display !== "none";
    switch (e.key) {
      case "/":
        e.preventDefault();
        searchInput.focus();
        searchInput.select();
        break;
      case "Escape":
        if (document.getElementById("tile-context-menu").style.display === "block") {
          hideTileContextMenu();
        } else if (document.getElementById("fullscreen-viewer")) {
          closeFullscreen();
        } else if (document.getElementById("import-dropdown").style.display === "block") {
          hideImportDropdown();
        } else if (closeTopOverlay()) {
          /* closed a modal / sheet */
        } else if (bulkMode) {
          toggleBulkMode(false);
        } else if (galleryFocusIdx >= 0 && inGallery) {
          setGalleryFocus(-1);
        } else if (postView.style.display !== "none" || poolView.style.display !== "none" || readerView.style.display !== "none") {
          goHome();
        }
        break;
      case "Enter":
        if (inGallery && galleryFocusIdx >= 0 && currentPosts[galleryFocusIdx]) {
          e.preventDefault();
          viewPost(currentPosts[galleryFocusIdx].id);
        }
        break;
      case "f":
        if (currentPostId && postView.style.display !== "none") {
          openFullscreen(currentPostId);
        }
        break;
      case "ArrowLeft":
        if (readerView.style.display !== "none") {
          e.preventDefault();
          readerPrev();
        } else if (inGallery && currentPosts.length) {
          e.preventDefault();
          moveGalleryFocus(-1);
        }
        break;
      case "ArrowRight":
        if (readerView.style.display !== "none") {
          e.preventDefault();
          readerNext();
        } else if (inGallery && currentPosts.length) {
          e.preventDefault();
          moveGalleryFocus(1);
        }
        break;
      case "ArrowUp":
        if (postView.style.display !== "none" && currentPosts.length) {
          e.preventDefault();
          navPost(-1);
        } else if (inGallery && currentPosts.length) {
          e.preventDefault();
          moveGalleryFocus(-gridColumnCount());
        }
        break;
      case "ArrowDown":
        if (postView.style.display !== "none" && currentPosts.length) {
          e.preventDefault();
          navPost(1);
        } else if (inGallery && currentPosts.length) {
          e.preventDefault();
          moveGalleryFocus(gridColumnCount());
        }
        break;
      case "r":
        goRandom();
        break;
      case "u":
        showUploadModal();
        break;
      case "p":
        showPools();
        break;
      case "g":
        goHome();
        break;
      case "0":
        setRatingFilter("any");
        break;
      case "1":
        setRatingFilter("s");
        break;
      case "2":
        setRatingFilter("q");
        break;
      case "3":
        setRatingFilter("e");
        break;
      case "i":
        const toggle = document.getElementById("infinite-scroll-toggle");
        if (toggle) {
          toggle.checked = !toggle.checked;
          toggleInfiniteScroll(toggle);
        }
        break;
      case "?":
        showShortcutHelp();
        break;
    }
  });
}

// Close the topmost open overlay (sheet > modals); returns true if one closed.
function closeTopOverlay() {
  const sheet = document.getElementById("mobile-menu");
  if (sheet && sheet.style.display !== "none") {
    hideMobileMenu();
    return true;
  }
  for (const id of ["upload-modal", "e621-modal", "board-modal", "shortcut-help"]) {
    const el = document.getElementById(id);
    if (el && el.style.display !== "none") {
      el.style.display = "none";
      if (id === "e621-modal" && e621PollTimer) {
        clearInterval(e621PollTimer);
        e621PollTimer = null;
      }
      return true;
    }
  }
  return false;
}

// Previous/next post while browsing the detail view
function navPost(delta) {
  const idx = currentPosts.findIndex((p) => p.id === Number(currentPostId));
  if (idx === -1) return;
  const next = idx + delta;
  if (next >= 0 && next < currentPosts.length) viewPost(currentPosts[next].id);
}

function showShortcutHelp() {
  const existing = document.getElementById("shortcut-help");
  if (existing) {
    existing.remove();
    return;
  }
  const help = document.createElement("div");
  help.id = "shortcut-help";
  help.className = "modal";
  help.style.display = "flex";
  help.innerHTML = `
    <div class="modal-content">
      <span class="close-btn" onclick="this.parentElement.parentElement.remove()">&times;</span>
      <h2>Keyboard Shortcuts</h2>
      <table class="shortcut-table">
        <tr><td><kbd>/</kbd></td><td>Focus search</td></tr>
        <tr><td><kbd>Esc</kbd></td><td>Back to gallery / close</td></tr>
        <tr><td><kbd>&uarr;</kbd> <kbd>&darr;</kbd></td><td>Previous / next post (detail view)</td></tr>
        <tr><td><kbd>&larr;</kbd> <kbd>&rarr;</kbd></td><td>Previous / next page (pool reader)</td></tr>
        <tr><td><kbd>0</kbd></td><td>Rating: any</td></tr>
        <tr><td><kbd>1</kbd></td><td>Rating: safe</td></tr>
        <tr><td><kbd>2</kbd></td><td>Rating: questionable</td></tr>
        <tr><td><kbd>3</kbd></td><td>Rating: explicit</td></tr>
        <tr><td><kbd>r</kbd></td><td>Random post</td></tr>
        <tr><td><kbd>u</kbd></td><td>Upload</td></tr>
        <tr><td><kbd>p</kbd></td><td>Pools</td></tr>
        <tr><td><kbd>g</kbd></td><td>Gallery</td></tr>
        <tr><td><kbd>i</kbd></td><td>Toggle infinite scroll</td></tr>
        <tr><td><kbd>f</kbd></td><td>Fullscreen image (detail view)</td></tr>
        <tr><td><kbd>Ctrl</kbd>+<kbd>K</kbd></td><td>Command palette</td></tr>
        <tr><td><kbd>&uarr;</kbd><kbd>&darr;</kbd><kbd>&larr;</kbd><kbd>&rarr;</kbd></td><td>Move tile focus (gallery)</td></tr>
        <tr><td><kbd>Enter</kbd></td><td>Open focused tile (gallery)</td></tr>
        <tr><td><kbd>?</kbd></td><td>This help</td></tr>
      </table>
    </div>`;
  help.onclick = (e) => {
    if (e.target === help) help.remove();
  };
  document.body.appendChild(help);
}

// Utils
function escHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatBytes(bytes) {
  if (!bytes) return "?";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(1)} ${units[i]}`;
}

const VIDEO_EXTS = ["webm", "mp4", "avi", "mov", "mkv"];
function isVideo(post) {
  const name = (post.filename || "").toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot === -1) return false;
  return VIDEO_EXTS.includes(name.slice(dot + 1));
}

// ---- Pools (webcomic reader) ----
let currentPoolPosts = [];
let currentPoolId = null;

let allPools = [];

function showPools() {
  navigate("/pools");
}

function renderPoolList(pools) {
  if (!pools.length) {
    poolList.innerHTML =
      "<p class='hint'>No pools imported yet. Use the e621 dialog → Pools tab to import the pools behind your favorites.</p>";
    return;
  }
  poolList.innerHTML = "";
  for (const pool of pools) {
    const card = document.createElement("div");
    card.className = "pool-card";
    card.onclick = () => openPool(pool.id);
    const name = pool.name || `Pool #${pool.id}`;
    card.innerHTML = `
      <div class="pool-card-info">
        <div class="pool-card-name">${escHtml(name)}</div>
        <div class="hint">${pool.post_count} pages · e621 pool #${pool.id}</div>
      </div>
      <button class="small-btn" onclick="event.stopPropagation(); deletePool(${pool.id})">Remove</button>
    `;
    poolList.appendChild(card);
  }
}

function filterPools() {
  const query = document.getElementById("pool-search-input").value.trim().toLowerCase();
  if (!query) {
    renderPoolList(allPools);
    return;
  }
  const filtered = allPools.filter((pool) => {
    const name = (pool.name || "").toLowerCase();
    return name.includes(query);
  });
  renderPoolList(filtered);
}

function openPool(poolId) {
  navigate("/pool/" + poolId);
}

function updateReaderProgress() {
  if (!currentPoolPosts.length || readerView.style.display === "none") return;
  const mid = window.scrollY + window.innerHeight / 2;
  let idx = 0;
  for (let i = 0; i < currentPoolPosts.length; i++) {
    const el = document.getElementById(`reader-page-${i}`);
    if (el && el.offsetTop <= mid) idx = i;
  }
  document.getElementById("reader-progress").textContent =
    `Page ${idx + 1} / ${currentPoolPosts.length}`;
}

function readerNext() {
  const mid = window.scrollY + window.innerHeight / 2;
  for (let i = 0; i < currentPoolPosts.length; i++) {
    const el = document.getElementById(`reader-page-${i}`);
    if (el && el.offsetTop > mid) {
      el.scrollIntoView({ behavior: "smooth" });
      return;
    }
  }
}

function readerPrev() {
  const mid = window.scrollY + window.innerHeight / 2;
  let target = null;
  for (let i = 0; i < currentPoolPosts.length; i++) {
    const el = document.getElementById(`reader-page-${i}`);
    if (el && el.offsetTop < mid - 10) target = el;
  }
  if (target) target.scrollIntoView({ behavior: "smooth" });
  else window.scrollTo({ top: 0, behavior: "smooth" });
}

async function deletePool(poolId) {
  if (!confirm("Remove this pool from the list? The imported pages stay in the gallery.")) return;
  try {
    await api(`/api/pools/${poolId}`, { method: "DELETE" });
    showPools();
  } catch (e) {
    alert(`Failed to remove pool: ${e.message}`);
  }
}

// Pools behind the user's favorites (loaded when the Pools tab is opened).
// IDs come back fast; names/counts are filled in lazily in the background.
let favoritePoolsLoaded = false;
const poolMetaCache = {}; // id -> {name, post_count}

async function loadFavoritePools(force = false) {
  if (favoritePoolsLoaded && !force) return;
  const list = document.getElementById("e621-pool-list");
  list.innerHTML = "<p class='hint'>Loading pools from your favorites...</p>";
  try {
    const refs = await apiWithTimeout("/api/e621/favorite-pools", 30000);
    favoritePoolsLoaded = true;
    if (!refs.length) {
      list.innerHTML =
        "<p class='hint'>None of your favorites belong to a pool.</p>";
      return;
    }
    list.innerHTML = "";
    for (const p of refs) {
      const item = document.createElement("label");
      item.className = "pool-import-item";
      item.dataset.poolId = p.id;
      item.innerHTML = `
        <input type="checkbox" value="${p.id}" checked />
        <span class="pool-import-name">${escHtml(p.name || `Pool #${p.id}`)}</span>
        <span class="hint">${p.post_count != null ? `${p.post_count} pages` : "…"}</span>
      `;
      list.appendChild(item);
      enrichPoolItem(item, p.id);
    }
  } catch (e) {
    list.innerHTML = `<p class="hint">Error: ${escHtml(e.message)} <button class="small-btn" onclick="loadFavoritePools(true)">Retry</button></p>`;
  }
}

async function enrichPoolItem(item, poolId) {
  if (poolMetaCache[poolId]) {
    applyPoolMeta(item, poolMetaCache[poolId]);
    return;
  }
  try {
    const meta = await apiWithTimeout(`/api/e621/pools/${poolId}/enrich`, 15000);
    poolMetaCache[poolId] = meta;
    applyPoolMeta(item, meta);
  } catch (_) {
    // leave the item as "Pool #id …" — import still works by id
  }
}

function applyPoolMeta(item, meta) {
  const nameEl = item.querySelector(".pool-import-name");
  const hintEl = item.querySelector(".hint");
  if (nameEl && meta.name) nameEl.textContent = meta.name;
  if (hintEl && meta.post_count != null) hintEl.textContent = `${meta.post_count} pages`;
}

function toggleAllPools(cb) {
  document
    .querySelectorAll('.pool-import-item input[type="checkbox"]')
    .forEach((el) => (el.checked = cb.checked));
}

// ---- e621 import ----
const e621Modal = document.getElementById("e621-modal");
const e621Progress = document.getElementById("e621-progress");
let e621PollTimer = null;
let e621Connected = false;
let activeImportJobId = null;
let importStatusPollTimer = null;

// Import dropdown menu
let importDropdownBound = false;

function showImportDropdown() {
  const dropdown = document.getElementById("import-dropdown");
  const btn = document.getElementById("import-btn");
  // Toggle: clicking the button again closes it (the old once-listener got
  // consumed by that same click and left the menu stuck open).
  if (dropdown.style.display === "block") {
    hideImportDropdown();
    return;
  }
  // Position right under the button, even when the header wraps.
  const r = btn.getBoundingClientRect();
  dropdown.style.top = r.bottom + 6 + "px";
  dropdown.style.right = Math.max(8, window.innerWidth - r.right) + "px";
  dropdown.style.display = "block";

  if (!importDropdownBound) {
    importDropdownBound = true;
    document.addEventListener("click", (e) => {
      const dd = document.getElementById("import-dropdown");
      const b = document.getElementById("import-btn");
      if (
        dd.style.display !== "none" &&
        !dd.contains(e.target) &&
        !b.contains(e.target)
      ) {
        hideImportDropdown();
      }
    });
  }
}

function hideImportDropdown() {
  document.getElementById("import-dropdown").style.display = "none";
}

// Mobile navigation
function isMobile() {
  return window.innerWidth <= 768;
}

function setupMobileNav() {
  const mobileNav = document.getElementById("mobile-nav");
  if (isMobile()) {
    mobileNav.style.display = "flex";
  } else {
    mobileNav.style.display = "none";
  }
  updateFabVisibility();
}

// The upload FAB only floats on list views (gallery, pool list). On mobile the
// post detail and reader views are filled with pictures, and the button would
// sit on top of them — so hide it there.
function updateFabVisibility() {
  const fab = document.querySelector(".fab");
  if (!fab) return;
  const onListView =
    galleryView.style.display !== "none" || poolView.style.display !== "none";
  fab.style.display = isMobile() && onListView ? "flex" : "none";
}

function mobileNav(section) {
  switch (section) {
    case "home":
      goHome();
      break;
    case "pools":
      showPools();
      break;
    case "upload":
      showUploadModal();
      break;
    case "random":
      goRandom();
      break;
    case "menu":
      showMobileMenu();
      break;
  }
}

// Keep the bottom-nav highlight in sync with the current route (instead of
// trusting click handlers / the global `event`).
function updateMobileNavActive() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  let sec = "";
  if (path === "/") sec = "home";
  else if (path === "/pools" || path.startsWith("/pool/")) sec = "pools";
  document.querySelectorAll(".mobile-nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.nav === sec);
  });
}

// Bottom-sheet menu (replaces the old prompt()-based one)
function showMobileMenu() {
  updateMobileMenuLabels();
  document.getElementById("mobile-menu").style.display = "flex";
}

function hideMobileMenu() {
  document.getElementById("mobile-menu").style.display = "none";
}

function updateMobileMenuLabels() {
  const el = document.getElementById("mm-theme-label");
  if (el) el.textContent = darkMode ? "Switch to light mode" : "Switch to dark mode";
}

// Theme toggle
function toggleTheme() {
  darkMode = !darkMode;
  document.body.classList.toggle("light-mode", !darkMode);
  localStorage.setItem("darkMode", darkMode);
}

function restoreThemePreference() {
  const saved = localStorage.getItem("darkMode");
  darkMode = saved === null ? true : saved === "true";
  document.body.classList.toggle("light-mode", !darkMode);
}

function showE621Modal() {
  e621Modal.style.display = "flex";
  e621Progress.innerHTML = "";
  refreshE621Account();
}

function hideE621Modal() {
  e621Modal.style.display = "none";
  if (e621PollTimer) {
    clearInterval(e621PollTimer);
    e621PollTimer = null;
  }
}

function refreshE621Account() {
  api("/api/e621/config")
    .then((cfg) => {
      e621Connected = cfg.connected;
      document.getElementById("e621-account-connected").style.display =
        cfg.connected ? "flex" : "none";
      document.getElementById("e621-account-login").style.display =
        cfg.connected ? "none" : "block";
      if (cfg.connected) {
        document.getElementById("e621-account-name").textContent =
          cfg.login || "?";
        document.getElementById("e621-account-uid").textContent = cfg.user_id
          ? `(user ID ${cfg.user_id})`
          : "";
      }
      const hint = document.getElementById("e621-fav-hint");
      if (hint) {
        hint.textContent = cfg.connected
          ? `Imports favorites of ${cfg.login || "your connected account"}.`
          : "Connect your e621 account above to use favorites.";
      }
    })
    .catch(() => {});
}

function setE621AccountMsg(msg, isError) {
  const el = document.getElementById("e621-account-msg");
  el.textContent = msg || "";
  el.style.color = isError ? "var(--danger)" : "var(--success)";
}

async function connectE621() {
  const login = document.getElementById("e621-login").value.trim();
  const apiKey = document.getElementById("e621-api-key").value.trim();
  const uidRaw = document.getElementById("e621-user-id").value.trim();
  if (!login || !apiKey) {
    setE621AccountMsg("Username and API key are required", true);
    return;
  }
  const body = { login, api_key: apiKey };
  if (uidRaw) body.user_id = parseInt(uidRaw);

  const btn = document.getElementById("e621-connect-btn");
  btn.disabled = true;
  btn.textContent = "Connecting...";
  setE621AccountMsg("Verifying with e621…", false);

  try {
    const cfg = await api("/api/e621/config", {
      method: "PUT",
      body: JSON.stringify(body),
    });
    e621Connected = true;
    setE621AccountMsg(`Connected as ${cfg.login}`, false);
    document.getElementById("e621-api-key").value = "";
    refreshE621Account();
  } catch (err) {
    setE621AccountMsg(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect";
  }
}

async function disconnectE621() {
  try {
    await api("/api/e621/config", { method: "DELETE" });
    e621Connected = false;
    setE621AccountMsg("Disconnected", false);
    refreshE621Account();
  } catch (err) {
    setE621AccountMsg(err.message, true);
  }
}

function toggleE621Mode() {
  const mode = document.querySelector('input[name="e621-mode"]:checked').value;
  document.getElementById("e621-tags-fields").style.display =
    mode === "tags" ? "block" : "none";
  document.getElementById("e621-fav-fields").style.display =
    mode === "favorites" ? "block" : "none";
  document.getElementById("e621-pool-fields").style.display =
    mode === "pools" ? "block" : "none";
  if (mode === "pools") loadFavoritePools();
}

async function startE621Import(e) {
  e.preventDefault();
  const mode = document.querySelector('input[name="e621-mode"]:checked').value;
  const limit = parseInt(document.getElementById("e621-limit").value) || 20;
  const body = { mode, limit };

  if (mode === "tags") {
    body.tags = document.getElementById("e621-tags").value.trim();
    if (!body.tags) {
      alert("Enter at least one tag");
      return;
    }
  } else if (mode === "pools") {
    // Pools need the connected account to discover favorite pools
    if (!e621Connected) {
      refreshE621Account();
      alert("Connect your e621 account first (top of this dialog)");
      return;
    }
    const checked = Array.from(
      document.querySelectorAll('.pool-import-item input[type="checkbox"]:checked')
    );
    if (!checked.length) {
      alert("Select at least one pool");
      return;
    }
    body.pool_ids = checked.map((cb) => parseInt(cb.value));
  } else {
    // Favorites use the saved account server-side
    if (!e621Connected) {
      refreshE621Account();
      alert("Connect your e621 account first (top of this dialog)");
      return;
    }
  }

  const btn = document.getElementById("e621-start");
  btn.disabled = true;
  btn.textContent = "Starting...";

  try {
    const res = await api("/api/e621/import", {
      method: "POST",
      body: JSON.stringify(body),
    });
    localStorage.setItem("lastE621JobId", res.job_id);
    e621Progress.innerHTML = `
      <div class="upload-item">
        <span>Importing&hellip;</span>
        <div class="progress-bar"><div class="progress-fill" id="e621-fill" style="width:0%"></div></div>
        <span class="status" id="e621-status">fetching from e621</span>
      </div>`;
    pollE621Job(res.job_id);
  } catch (err) {
    e621Progress.innerHTML = `<div class="upload-item"><span class="status error">${escHtml(err.message)}</span></div>`;
    btn.disabled = false;
    btn.textContent = "Start Import";
  }
}

function pollE621Job(jobId) {
  const btn = document.getElementById("e621-start");
  activeImportJobId = jobId;
  showImportStatusBar();

  e621PollTimer = setInterval(async () => {
    let job;
    try {
      job = await api(`/api/e621/jobs/${jobId}`);
    } catch (e) {
      return; // keep polling on transient errors
    }

    const processed = job.done + job.skipped + job.failed;
    updateImportStatusBar(job);

    const fill = document.getElementById("e621-fill");
    const status = document.getElementById("e621-status");
    if (fill) {
      fill.style.width = job.total
        ? Math.round((100 * processed) / job.total) + "%"
        : "5%";
    }
    if (status) {
      status.textContent = `${processed}/${job.total} (imported ${job.done}, skipped ${job.skipped}, failed ${job.failed})`;
    }

    if (job.status !== "running" && job.status !== "paused") {
      clearInterval(e621PollTimer);
      e621PollTimer = null;
      activeImportJobId = null;
      localStorage.removeItem("lastE621JobId");
      hideImportStatusBar();
      btn.disabled = false;
      btn.textContent = "Start Import";
      if (status) {
        if (job.status === "done") {
          status.textContent = `Done — imported ${job.done}, skipped ${job.skipped}, failed ${job.failed}`;
          status.className = "status done";
        } else if (job.status === "cancelled") {
          status.textContent = `Cancelled — imported ${job.done} before stopping`;
          status.className = "status done";
        } else {
          status.textContent = `Failed: ${job.errors.join("; ") || "unknown error"}`;
          status.className = "status error";
        }
      }
      if (job.done > 0) {
        loadPosts(1, true);
        updateTagFilterBar();
      }
    }
  }, 1500);
}

// ---- Import status bar (global, visible on all pages) ----
function showImportStatusBar() {
  document.getElementById("import-status-widget").style.display = "block";
}

function hideImportStatusBar() {
  document.getElementById("import-status-widget").style.display = "none";
}

function updateImportStatusBar(job) {
  const processed = job.done + job.skipped + job.failed;
  const pct = job.total ? Math.round((100 * processed) / job.total) : 0;
  document.getElementById("import-status-fill").style.width = pct + "%";
  document.getElementById("import-status-percent").textContent = pct + "%";
  document.getElementById("import-status-count").textContent =
    `${processed}/${job.total}`;
  const labels = {
    running: "Importing from e621...",
    paused: "Paused — resumes where it left off",
  };
  document.getElementById("import-status-text").textContent =
    labels[job.status] || `Import ${job.status}`;

  // Pause/Cancel controls only while the job is live
  const controls = document.getElementById("import-status-controls");
  const pauseBtn = document.getElementById("import-pause-btn");
  const live = job.status === "running" || job.status === "paused";
  if (controls) controls.style.display = live ? "flex" : "none";
  if (pauseBtn) {
    pauseBtn.textContent = job.status === "paused" ? "▶ Resume" : "⏸ Pause";
    pauseBtn.onclick = () =>
      importControl(job.status === "paused" ? "resume" : "pause");
  }
}

// Pause / resume / cancel the active e621 job. The backend checks between
// batches, so in-flight downloads finish cleanly before the state changes.
async function importControl(action) {
  if (!activeImportJobId) return;
  try {
    // Neutral job endpoints — same registry for e621 and board imports
    await api(`/api/jobs/${activeImportJobId}/${action}`, { method: "POST" });
    const labels = { pause: "Paused", resume: "Resumed", cancel: "Cancelling after current batch…" };
    toast(labels[action] || action, "info");
  } catch (e) {
    toast(`Import control failed: ${e.message}`, "error");
  }
}

// Check for a running import on page load (in case user refreshed mid-import)
async function checkImportStatus() {
  try {
    // Try to find any running job — the API doesn't have a "list jobs" endpoint,
    // so we'll check the last known job ID from localStorage, or skip if none.
    const lastJobId = localStorage.getItem("lastE621JobId");
    if (!lastJobId) return;

    const job = await api(`/api/e621/jobs/${lastJobId}`);
    if (job.status === "running" || job.status === "paused") {
      activeImportJobId = lastJobId;
      showImportStatusBar();
      updateImportStatusBar(job);
      // Resume polling
      e621PollTimer = setInterval(async () => {
        let j;
        try {
          j = await api(`/api/e621/jobs/${lastJobId}`);
        } catch (e) {
          return;
        }
        updateImportStatusBar(j);
        if (j.status !== "running" && j.status !== "paused") {
          clearInterval(e621PollTimer);
          e621PollTimer = null;
          activeImportJobId = null;
          localStorage.removeItem("lastE621JobId");
          hideImportStatusBar();
          loadPosts(1, true);
          updateTagFilterBar();
        }
      }, 1500);
    }
  } catch (_) {
    // Job not found or API error — ignore
  }
}

// ---- Sync button: real e621 sync ----
// There is no dedicated "delta" endpoint, but re-running a favorites import
// IS an efficient sync: the backend skips posts it already has by e621 id
// before any download, so this only fetches the current favorites list and
// imports whatever is new since last time.
const SYNC_LIMIT = 2000;
let syncPollTimer = null;

async function refreshE621() {
  const btn = document.getElementById("refresh-btn");

  if (activeImportJobId || syncPollTimer) {
    toast("An import/sync is already running — watch the progress widget.", "info");
    return;
  }

  // Favorites sync needs a connected e621 account.
  let cfg = null;
  try {
    cfg = await api("/api/e621/config");
  } catch (_) {}
  if (!cfg || !cfg.connected) {
    showE621Modal();
    setE621AccountMsg("Connect your e621 account first — sync imports new favorites.", true);
    return;
  }

  btn.disabled = true;
  btn.textContent = "⟳ Syncing...";

  try {
    const res = await api("/api/e621/import", {
      method: "POST",
      body: JSON.stringify({ mode: "favorites", limit: SYNC_LIMIT }),
    });
    localStorage.setItem("lastE621JobId", res.job_id);
    pollSyncJob(res.job_id, btn);
  } catch (e) {
    btn.textContent = "⟳ Error";
    setTimeout(() => {
      btn.textContent = "⟳ Sync";
      btn.disabled = false;
    }, 2000);
  }
}

function pollSyncJob(jobId, btn) {
  activeImportJobId = jobId;
  showImportStatusBar();
  document.getElementById("import-status-text").textContent =
    "Syncing with e621...";

  syncPollTimer = setInterval(async () => {
    let job;
    try {
      job = await api(`/api/e621/jobs/${jobId}`);
    } catch (_) {
      return; // transient error — keep polling
    }
    updateImportStatusBar(job);

    if (job.status === "running" || job.status === "paused") return;

    clearInterval(syncPollTimer);
    syncPollTimer = null;
    localStorage.removeItem("lastE621JobId");
    hideImportStatusBar();

    const fresh = job.done || 0;
    activeImportJobId = null;
    document.getElementById("import-status-text").textContent =
      job.status === "done"
        ? `Sync done — ${fresh} new, ${job.skipped} already had`
        : job.status === "cancelled"
          ? `Sync cancelled — ${fresh} new before stopping`
          : `Sync failed: ${(job.errors || []).join("; ") || "unknown"}`;

    if (job.status === "done" && fresh > 0) {
      loadPosts(1, true);
      updateTagFilterBar();
    }

    btn.disabled = false;
    btn.textContent = job.status === "done" ? (fresh ? `⟳ +${fresh} new` : "⟳ Up to date") : "⟳ Error";
    setTimeout(() => {
      btn.textContent = "⟳ Sync";
    }, 2500);
  }, 1500);
}

// ============================================================
// QOL features: toasts, skeletons, gallery keyboard nav,
// command palette, tile context menu, favorites, bulk mode,
// inline tag editing, duplicates, saved searches
// ============================================================

// ---- Toast notifications ----
function toast(msg, type = "info", ms = 3200) {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    document.body.appendChild(container);
  }
  const el = document.createElement("div");
  el.className = "toast toast-" + type;
  el.textContent = msg;
  container.appendChild(el);
  requestAnimationFrame(function () { el.classList.add("show"); });
  setTimeout(function () {
    el.classList.remove("show");
    setTimeout(function () { el.remove(); }, 300);
  }, ms);
}

// ---- Skeleton shimmer while the gallery loads ----
function showSkeletonTiles() {
  galleryGrid.innerHTML = "";
  var frag = document.createDocumentFragment();
  var ratios = [0.75, 1.0, 1.33, 0.6];
  for (var i = 0; i < 12; i++) {
    var sk = document.createElement("div");
    sk.className = "skeleton-tile";
    sk.dataset.ratio = String(ratios[i % ratios.length]);
    frag.appendChild(sk);
  }
  galleryGrid.appendChild(frag);
  layoutGallery();
}

// ---- Gallery keyboard navigation ----
function setGalleryFocus(idx) {
  var items = Array.from(galleryGrid.querySelectorAll(".gallery-item"));
  if (!items.length) {
    galleryFocusIdx = -1;
    return;
  }
  idx = Math.max(0, Math.min(items.length - 1, idx));
  items.forEach(function (el, i) { el.classList.toggle("tile-focused", i === idx); });
  galleryFocusIdx = idx;
  items[idx].scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function moveGalleryFocus(delta) {
  if (galleryFocusIdx < 0) {
    setGalleryFocus(delta > 0 ? 0 : currentPosts.length - 1);
  } else {
    setGalleryFocus(galleryFocusIdx + delta);
  }
}

// ---- Command palette (Ctrl/Cmd+K) ----
var CMD_ACTIONS = [
  { label: "Go to gallery", hint: "G", run: function () { goHome(); } },
  { label: "Upload image", hint: "U", run: function () { showUploadModal(); } },
  { label: "Open pools", hint: "P", run: function () { showPools(); } },
  { label: "Random post", hint: "R", run: function () { goRandom(); } },
  { label: "Sync with e621", run: function () { refreshE621(); } },
  { label: "Import from e621", run: function () { showE621Modal(); } },
  { label: "Toggle dark/light theme", run: function () { toggleTheme(); } },
  { label: "Keyboard shortcuts", hint: "?", run: function () { showShortcutHelp(); } },
];
var cmdPaletteEl = null;
var cmdResults = [];
var cmdIndex = 0;

function toggleCmdPalette() {
  if (cmdPaletteEl) closeCmdPalette();
  else openCmdPalette();
}

function openCmdPalette() {
  hideTileContextMenu();
  var overlay = document.createElement("div");
  overlay.id = "cmd-palette";
  overlay.className = "cmd-overlay";
  overlay.innerHTML =
    '<div class="cmd-box">' +
    '<input type="text" id="cmd-input" placeholder="Search tags, posts, or actions..." autocomplete="off" />' +
    '<div id="cmd-results" class="cmd-results"></div>' +
    "</div>";
  document.body.appendChild(overlay);
  cmdPaletteEl = overlay;

  var input = document.getElementById("cmd-input");
  overlay.addEventListener("click", function (e) {
    if (e.target === overlay) closeCmdPalette();
  });
  input.addEventListener("input", function () { updateCmdResults(input.value.trim()); });
  input.addEventListener("keydown", function (e) {
    var items = document.querySelectorAll("#cmd-results .cmd-item");
    if (e.key === "ArrowDown") {
      e.preventDefault();
      cmdIndex = Math.min(cmdIndex + 1, items.length - 1);
      highlightCmd(items);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      cmdIndex = Math.max(cmdIndex - 1, 0);
      highlightCmd(items);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (cmdResults[cmdIndex]) cmdResults[cmdIndex].run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeCmdPalette();
    }
  });

  updateCmdResults("");
  input.focus();
}

function closeCmdPalette() {
  if (cmdPaletteEl) {
    cmdPaletteEl.remove();
    cmdPaletteEl = null;
  }
}

function highlightCmd(items) {
  items.forEach(function (el, i) { el.classList.toggle("active", i === cmdIndex); });
  if (items[cmdIndex]) items[cmdIndex].scrollIntoView({ block: "nearest" });
}

var cmdTagDebounce = null;
function updateCmdResults(query) {
  cmdIndex = 0;
  var resultsEl = document.getElementById("cmd-results");
  if (!resultsEl) return;

  var q = query.toLowerCase();
  var actions = CMD_ACTIONS.filter(function (a) {
    return !q || a.label.toLowerCase().indexOf(q) !== -1;
  }).map(function (a) {
    return {
      html: '<span class="cmd-label">' + escHtml(a.label) + "</span>" +
        (a.hint ? '<span class="cmd-hint">' + a.hint + "</span>" : ""),
      run: function () { closeCmdPalette(); a.run(); },
    };
  });

  var idMatch = query.match(/^#?(\d+)$/);
  var posts = idMatch
    ? [{
        html: '<span class="cmd-label">Open post #' + idMatch[1] + '</span><span class="cmd-hint">enter</span>',
        run: function () { closeCmdPalette(); viewPost(Number(idMatch[1])); },
      }]
    : [];

  cmdResults = posts.concat(actions);
  renderCmdItems(resultsEl);

  clearTimeout(cmdTagDebounce);
  if (query.length >= 1 && !idMatch) {
    cmdTagDebounce = setTimeout(function () {
      api("/api/tags/autocomplete?q=" + encodeURIComponent(query) + "&limit=6")
        .then(function (data) {
          var list = data.tags || [];
          var tagItems = list.slice(0, 6).map(function (t) {
            return {
              html: '<span class="cmd-label">' + escHtml(t.name) + '</span><span class="cmd-hint">' + (t.count != null ? t.count : "") + "</span>",
              run: function () { closeCmdPalette(); searchTag(t.name); },
            };
          });
          var input = document.getElementById("cmd-input");
          if (!input || input.value.trim().toLowerCase() !== q) return;
          cmdResults = posts.concat(tagItems, actions);
          renderCmdItems(resultsEl);
        })
        .catch(function () {});
    }, 180);
  }
}

function renderCmdItems(resultsEl) {
  resultsEl.innerHTML = cmdResults.length
    ? cmdResults.map(function (r, i) {
        return '<div class="cmd-item' + (i === cmdIndex ? " active" : "") + '" data-i="' + i + '">' + r.html + "</div>";
      }).join("")
    : '<div class="cmd-empty">No matches</div>';
  resultsEl.querySelectorAll(".cmd-item").forEach(function (el) {
    el.addEventListener("click", function () {
      var r = cmdResults[Number(el.dataset.i)];
      if (r) r.run();
    });
    el.addEventListener("mousemove", function () {
      cmdIndex = Number(el.dataset.i);
      highlightCmd(resultsEl.querySelectorAll(".cmd-item"));
    });
  });
}

// ---- Tile right-click menu ----
function showTileContextMenu(e, post) {
  e.preventDefault();
  e.stopPropagation();
  var menu = document.getElementById("tile-context-menu");
  menu.innerHTML = "";
  function add(label, fn) {
    var b = document.createElement("button");
    b.className = "dropdown-item";
    b.textContent = label;
    b.onclick = function () { hideTileContextMenu(); fn(); };
    menu.appendChild(b);
  }
  add("Open post", function () { viewPost(post.id); });
  add("Copy link", function () {
    copyToClipboard(location.origin + "/post/" + post.id).then(function () {
      toast("Link copied to clipboard", "success");
    });
  });
  add("Download", function () {
    var a = document.createElement("a");
    a.href = "/api/images/" + post.hash;
    a.download = post.filename;
    a.click();
  });
  if (post.tags.length) {
    add('Search tag "' + post.tags[0].name + '"', function () { searchTag(post.tags[0].name); });
  }
  if (post.e621_id) {
    add("Open on e621", function () { window.open("https://e621.net/posts/" + post.e621_id, "_blank"); });
  }
  menu.style.display = "block";
  var x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
  var y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
  menu.style.left = Math.max(4, x) + "px";
  menu.style.top = Math.max(4, y) + "px";
}

function hideTileContextMenu() {
  var menu = document.getElementById("tile-context-menu");
  if (menu) menu.style.display = "none";
}

// Clipboard write with plain-http fallback (same trick as copyTags)
function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); });
  }
  legacyCopy(text);
  return Promise.resolve();
}

function legacyCopy(text) {
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

// ---- Favorites ----
function setFavFilter() {
  currentFavOnly = !currentFavOnly;
  var btn = document.getElementById("fav-filter-btn");
  if (btn) btn.classList.toggle("active", currentFavOnly);
  history.replaceState({}, "", galleryUrl());
  goHome();
  loadPosts(1, true);
}

function toggleFavoritePost() {
  if (!currentPostData) return;
  var next = !currentPostData.favorite;
  api("/api/posts/" + currentPostData.id + "/favorite", {
    method: "POST",
    body: JSON.stringify({ favorite: next }),
  })
    .then(function () {
      currentPostData.favorite = next;
      var gp = currentPosts.find(function (p) { return p.id === currentPostData.id; });
      if (gp) gp.favorite = next;
      var btn = document.getElementById("fav-toggle-btn");
      if (btn) {
        btn.classList.toggle("active", next);
        btn.innerHTML = next ? "★ Favorited" : "☆ Favorite";
      }
      toast(next ? "Post #" + currentPostData.id + " favorited" : "Removed from favorites", "success");
    })
    .catch(function (e) {
      toast("Failed to update favorite: " + e.message, "error");
    });
}

// ---- Bulk selection mode ----
function toggleBulkMode(force) {
  bulkMode = typeof force === "boolean" ? force : !bulkMode;
  selectedPosts.clear();
  var btn = document.getElementById("select-mode-btn");
  if (btn) btn.classList.toggle("active", bulkMode);
  galleryGrid
    .querySelectorAll(".gallery-item.selected")
    .forEach(function (el) { el.classList.remove("selected"); });
  updateBulkBar();
  if (bulkMode) toast("Select mode on — click tiles to select them", "info");
}

function togglePostSelection(id, item) {
  if (selectedPosts.has(id)) {
    selectedPosts.delete(id);
    item.classList.remove("selected");
  } else {
    selectedPosts.add(id);
    item.classList.add("selected");
  }
  updateBulkBar();
}

function updateBulkBar() {
  var bar = document.getElementById("bulk-bar");
  if (!bar) return;
  if (!bulkMode) {
    bar.style.display = "none";
    return;
  }
  bar.style.display = "flex";
  bar.innerHTML =
    '<span class="bulk-count">' + selectedPosts.size + " selected</span>" +
    '<button onclick="bulkAddTag()">+ Tag</button>' +
    '<button onclick="bulkRemoveTag()">- Tag</button>' +
    '<button onclick="bulkFavorite()">Star Favorite</button>' +
    '<button class="bulk-danger" onclick="bulkDelete()">Delete</button>' +
    '<button onclick="toggleBulkMode(false)">Done</button>';
}

// Run an async fn over every selected post, reporting progress via toast.
function bulkRun(label, fn) {
  var ids = Array.from(selectedPosts);
  if (!ids.length) {
    toast("Nothing selected", "info");
    return;
  }
  var ok = 0;
  var fail = 0;
  var chain = Promise.resolve();
  ids.forEach(function (id) {
    chain = chain.then(function () {
      return fn(id).then(
        function () { ok++; },
        function () { fail++; }
      );
    });
  });
  chain.then(function () {
    toast(label + ": " + ok + " done" + (fail ? ", " + fail + " failed" : ""), fail ? "error" : "success");
    toggleBulkMode(false);
    loadPosts(1, true);
    updateTagFilterBar();
  });
}

function bulkAddTag() {
  var tag = window.prompt("Tag to add to all selected posts:");
  if (!tag || !tag.trim()) return;
  tag = tag.trim();
  bulkRun('Added "' + tag + '"', function (id) {
    return api("/api/posts/" + id + "/tags", {
      method: "POST",
      body: JSON.stringify({ add: [tag] }),
    });
  });
}

function bulkRemoveTag() {
  var tag = window.prompt("Tag to remove from all selected posts:");
  if (!tag || !tag.trim()) return;
  tag = tag.trim();
  bulkRun('Removed "' + tag + '"', function (id) {
    return api("/api/posts/" + id + "/tags", {
      method: "POST",
      body: JSON.stringify({ remove: [tag] }),
    });
  });
}

function bulkFavorite() {
  bulkRun("Favorited", function (id) {
    return api("/api/posts/" + id + "/favorite", {
      method: "POST",
      body: JSON.stringify({ favorite: true }),
    });
  });
}

function bulkDelete() {
  var n = selectedPosts.size;
  if (!window.confirm("Delete " + n + " post" + (n > 1 ? "s" : "") + "? This cannot be undone.")) return;
  bulkRun("Deleted", function (id) {
    return api("/api/posts/" + id, { method: "DELETE" });
  });
}

// ---- Inline tag editing on the post page ----
function removeTagFromPost(name) {
  if (!currentPostData) return;
  api("/api/posts/" + currentPostData.id + "/tags", {
    method: "POST",
    body: JSON.stringify({ remove: [name] }),
  })
    .then(function (res) {
      currentPostData = res.post;
      renderPost(res.post);
      setTimeout(setupZoomPan, 50); // re-bind zoom/pan on the fresh DOM
      toast('Removed tag "' + name + '"', "success");
    })
    .catch(function (e) {
      toast("Failed to remove tag: " + e.message, "error");
    });
}

function handleTagAddKey(e) {
  if (e.key === "Enter") {
    e.preventDefault();
    var value = e.target.value.trim();
    if (!value) return;
    addTagToPost(value);
  } else if (e.key === "Escape") {
    e.target.value = "";
    e.target.blur();
  }
}

function addTagToPost(name) {
  if (!currentPostData) return;
  api("/api/posts/" + currentPostData.id + "/tags", {
    method: "POST",
    body: JSON.stringify({ add: [name] }),
  })
    .then(function (res) {
      currentPostData = res.post;
      renderPost(res.post);
      setTimeout(setupZoomPan, 50);
      toast(res.added ? 'Added tag "' + name + '"' : '"' + name + '" was already on this post', res.added ? "success" : "info");
    })
    .catch(function (e) {
      toast("Failed to add tag: " + e.message, "error");
    });
}

// ---- Duplicate detection ----
function loadDuplicates(postId) {
  var el = document.getElementById("post-duplicates");
  if (!el) return;
  api("/api/posts/" + postId + "/duplicates")
    .then(function (data) {
      var dups = data.duplicates || [];
      if (!dups.length) return;
      el.style.display = "";
      el.innerHTML =
        '<span class="info-label">Duplicates</span>' +
        '<span class="info-value">' +
        dups
          .map(function (d) {
            return '<a href="#" onclick="event.preventDefault(); viewPost(' + d.id + ')" class="e621-link">#' + d.id + "</a>";
          })
          .join(", ") +
        ' <span class="hint">— same size, likely re-encodes</span></span>';
    })
    .catch(function () {
      // duplicates are optional info — stay silent
    });
}

// ---- Saved searches / filter presets (localStorage) ----
function getSavedSearches() {
  try {
    return JSON.parse(localStorage.getItem("savedSearches") || "[]");
  } catch (_) {
    return [];
  }
}

function setSavedSearches(list) {
  localStorage.setItem("savedSearches", JSON.stringify(list));
}

function toggleSavedSearchMenu(e) {
  e.stopPropagation();
  var menu = document.getElementById("saved-search-menu");
  if (menu.style.display === "block") {
    menu.style.display = "none";
    return;
  }
  renderSavedSearchMenu();
  menu.style.display = "block";
}

function renderSavedSearchMenu() {
  var menu = document.getElementById("saved-search-menu");
  var list = getSavedSearches();
  menu.innerHTML = "";

  var saveItem = document.createElement("button");
  saveItem.className = "dropdown-item";
  saveItem.textContent = "Save current search...";
  saveItem.onclick = function () {
    var name = window.prompt("Name this search:", currentQuery || "All posts");
    if (!name) return;
    list.push({ name: name, q: currentQuery, rating: currentRating, fav: currentFavOnly });
    setSavedSearches(list);
    renderSavedSearchMenu();
    toast('Saved "' + name + '"', "success");
  };
  menu.appendChild(saveItem);

  if (!list.length) {
    var hint = document.createElement("div");
    hint.className = "dropdown-desc";
    hint.style.padding = "8px 12px";
    hint.textContent = "No saved searches yet.";
    menu.appendChild(hint);
    return;
  }

  list.forEach(function (s, i) {
    var row = document.createElement("div");
    row.className = "saved-search-row";
    var apply = document.createElement("button");
    apply.className = "dropdown-item saved-search-apply";
    apply.textContent = s.name + (s.q ? " — " + s.q : "") + (s.fav ? " ★" : "");
    apply.onclick = function () { applySavedSearch(i); };
    var del = document.createElement("button");
    del.className = "saved-search-del";
    del.textContent = "×";
    del.title = "Delete saved search";
    del.onclick = function (e) {
      e.stopPropagation();
      list.splice(i, 1);
      setSavedSearches(list);
      renderSavedSearchMenu();
    };
    row.appendChild(apply);
    row.appendChild(del);
    menu.appendChild(row);
  });
}

function applySavedSearch(i) {
  var s = getSavedSearches()[i];
  if (!s) return;
  document.getElementById("saved-search-menu").style.display = "none";
  currentQuery = s.q || "";
  searchInput.value = currentQuery;
  currentRating = ["s", "q", "e", "unknown"].indexOf(s.rating) !== -1 ? s.rating : "any";
  document.querySelectorAll(".rating-btn[data-rating]").forEach(function (btn) {
    btn.classList.toggle("active", btn.dataset.rating === currentRating);
  });
  currentFavOnly = !!s.fav;
  var favBtn = document.getElementById("fav-filter-btn");
  if (favBtn) favBtn.classList.toggle("active", currentFavOnly);
  navigate(galleryUrl());
}

// ---- Global dismiss handlers for floating menus ----
document.addEventListener("click", function (e) {
  var menu = document.getElementById("tile-context-menu");
  if (menu && menu.style.display === "block" && !menu.contains(e.target)) {
    hideTileContextMenu();
  }
  var saved = document.getElementById("saved-search-menu");
  if (saved && saved.style.display === "block" && !saved.contains(e.target)) {
    saved.style.display = "none";
  }
});
window.addEventListener(
  "scroll",
  function () {
    hideTileContextMenu();
  },
  { passive: true }
);

// ============================================================
// Multi-board import (Danbooru / Safebooru / Gelbooru / Konachan)
// + source-site filter chips and tile badges
// ============================================================

// ---- Source filter bar ----
const SOURCE_FILTERS = [
  { id: null, label: "All sources" },
  { id: "e621", label: "e621" },
  { id: "danbooru", label: "Danbooru" },
  { id: "safebooru", label: "Safebooru" },
  { id: "gelbooru", label: "Gelbooru" },
  { id: "konachan", label: "Konachan" },
  { id: "local", label: "Local" },
];

function setupSourceFilterBar() {
  var bar = document.getElementById("source-filter-bar");
  if (!bar) return;
  bar.innerHTML = SOURCE_FILTERS.map(function (f) {
    return (
      '<button class="source-chip" data-site="' + (f.id || "") + '" onclick="setSiteFilter(' +
      (f.id ? "'" + f.id + "'" : "null") +
      ')">' + f.label + "</button>"
    );
  }).join("");
  updateSourceFilterBar();
}

function updateSourceFilterBar() {
  var bar = document.getElementById("source-filter-bar");
  if (!bar) return;
  bar.querySelectorAll(".source-chip").forEach(function (btn) {
    var site = btn.dataset.site || null;
    btn.classList.toggle("active", site === currentSite);
  });
}

function setSiteFilter(site) {
  if (currentSite === site) return;
  currentSite = site;
  updateSourceFilterBar();
  history.replaceState({}, "", galleryUrl());
  goHome();
  loadPosts(1, true);
}

// ---- Board import modal ----
var boardImportSite = null;
var boardPollTimer = null;

function showBoardImport(site) {
  boardImportSite = site;
  var meta = SITE_META[site];
  document.getElementById("board-modal-title").textContent =
    "Import from " + (meta ? meta.label : site);
  document.getElementById("board-tags").value = "";
  document.getElementById("board-progress").innerHTML = "";
  var btn = document.getElementById("board-start");
  btn.disabled = false;
  btn.textContent = "Start Import";
  var creds = document.getElementById("board-creds");
  creds.style.display = site === "gelbooru" ? "block" : "none";
  if (site === "gelbooru") loadBoardCreds();
  document.getElementById("board-modal").style.display = "flex";
}

function hideBoardModal() {
  document.getElementById("board-modal").style.display = "none";
}

function loadBoardCreds() {
  var status = document.getElementById("board-creds-status");
  status.textContent = "Checking credentials...";
  api("/api/boards/config")
    .then(function (data) {
      var entry = (data.configs || []).find(function (c) { return c.site === boardImportSite; });
      if (entry && entry.connected) {
        status.textContent = "Connected" + (entry.user_id ? " (user " + entry.user_id + ")" : "") + " — saved credentials will be used.";
      } else {
        status.textContent = "Not connected — Gelbooru blocks anonymous API access. Enter the api_key + user_id from your Gelbooru account page.";
      }
    })
    .catch(function (e) {
      status.textContent = "Could not check credentials: " + e.message;
    });
}

function saveBoardCreds() {
  var key = document.getElementById("board-api-key").value.trim();
  var uid = document.getElementById("board-user-id").value.trim();
  if (!key) {
    toast("Enter an API key first", "error");
    return;
  }
  var body = { site: boardImportSite, api_key: key };
  if (uid) body.user_id = Number(uid);
  api("/api/boards/config", { method: "PUT", body: JSON.stringify(body) })
    .then(function () {
      toast("Credentials verified and saved", "success");
      document.getElementById("board-api-key").value = "";
      document.getElementById("board-user-id").value = "";
      loadBoardCreds();
    })
    .catch(function (e) {
      toast("Credential check failed: " + e.message, "error");
    });
}

function forgetBoardCreds() {
  api("/api/boards/config?site=" + boardImportSite, { method: "DELETE" })
    .then(function () {
      toast("Credentials forgotten", "success");
      loadBoardCreds();
    })
    .catch(function (e) {
      toast("Failed: " + e.message, "error");
    });
}

function startBoardImport() {
  var btn = document.getElementById("board-start");
  var body = {
    site: boardImportSite,
    tags: document.getElementById("board-tags").value.trim(),
    limit: parseInt(document.getElementById("board-limit").value) || 20,
  };
  if (boardImportSite === "gelbooru") {
    var once = document.getElementById("board-creds-once").checked;
    var key = document.getElementById("board-api-key").value.trim();
    if (once && key) {
      body.api_key = key;
      var uid = document.getElementById("board-user-id").value.trim();
      if (uid) body.user_id = Number(uid);
    }
  }
  btn.disabled = true;
  btn.textContent = "Starting...";
  api("/api/import", { method: "POST", body: JSON.stringify(body) })
    .then(function (res) {
      localStorage.setItem("lastE621JobId", res.job_id);
      document.getElementById("board-progress").innerHTML =
        '<div class="upload-item"><span>Importing&hellip;</span>' +
        '<div class="progress-bar"><div class="progress-fill" id="board-fill" style="width:0%"></div></div>' +
        '<span class="status" id="board-status">fetching</span></div>';
      btn.textContent = "Start Import";
      pollBoardJob(res.job_id);
    })
    .catch(function (e) {
      btn.disabled = false;
      btn.textContent = "Start Import";
      document.getElementById("board-progress").innerHTML =
        '<div class="upload-item"><span class="status error">' + escHtml(e.message) + "</span></div>";
      toast(e.message, "error");
    });
}

// Generic job poller for board imports — shares the status widget and the
// pause/resume/cancel controls with e621 imports (same job registry).
function pollBoardJob(jobId) {
  activeImportJobId = jobId;
  showImportStatusBar();
  boardPollTimer = setInterval(function () {
    api("/api/jobs/" + jobId)
      .then(function (job) {
        updateImportStatusBar(job);
        var fill = document.getElementById("board-fill");
        var status = document.getElementById("board-status");
        var processed = job.done + job.skipped + job.failed;
        if (fill) fill.style.width = job.total ? Math.round((100 * processed) / job.total) + "%" : "5%";
        if (status) status.textContent = processed + "/" + job.total;
        if (job.status !== "running" && job.status !== "paused") {
          clearInterval(boardPollTimer);
          boardPollTimer = null;
          activeImportJobId = null;
          localStorage.removeItem("lastE621JobId");
          hideImportStatusBar();
          var msg =
            job.status === "done"
              ? "Import done — " + job.done + " new, " + job.skipped + " skipped"
              : job.status === "cancelled"
                ? "Import cancelled after " + job.done
                : "Import failed: " + ((job.errors || []).join("; ") || "unknown");
          toast(msg, job.status === "done" || job.status === "cancelled" ? "success" : "error");
          if (job.done > 0) {
            loadPosts(1, true);
            updateTagFilterBar();
          }
        }
      })
      .catch(function () {
        /* transient — keep polling */
      });
  }, 1500);
}
