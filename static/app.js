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
  history.pushState({}, "", url);
  routeFromLocation();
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
  const qs = params.toString();
  return qs ? `/?${qs}` : "/";
}

function routeFromLocation() {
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
    // Unknown path → treat as the gallery
    history.replaceState({}, "", galleryUrl());
    renderGalleryRoute(new URLSearchParams(location.search));
  }
}

window.addEventListener("popstate", routeFromLocation);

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

  // Only refetch when the query/rating actually changed since the last
  // gallery load — popping back to the gallery must not refetch.
  const shouldReload =
    !galleryLoaded || q !== currentQuery || rating !== currentRating;

  if (q !== currentQuery) {
    currentQuery = q;
    searchInput.value = q;
  }
  if (rating !== currentRating) {
    currentRating = rating;
    document.querySelectorAll(".rating-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.rating === rating);
    });
  }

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
    alert(`Failed to load post: ${e.message}`);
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
  setupKeyboardShortcuts();
  setupInfiniteScroll();
  restoreInfiniteScrollPref();
  restoreThemePreference();
  setupMobileNav();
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

    const data = await api(`/api/posts?${params}`);
    totalPosts = data.total;

    if (reset) {
      currentPosts = data.posts;
      galleryGrid.innerHTML = "";
      renderedCount = 0;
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
    galleryStatus.textContent = `Error: ${e.message}`;
  }
}

function ratingClass(rating) {
  switch ((rating || "").toLowerCase()) {
    case "g":
    case "safe":
      return "rating-safe";
    case "q":
    case "questionable":
      return "rating-mature";
    case "e":
    case "explicit":
      return "rating-adult";
    default:
      return "rating-unknown";
  }
}

function ratingBadge(rating) {
  const cls = ratingClass(rating);
  const label = { "rating-safe": "S", "rating-mature": "Q", "rating-adult": "E" }[cls] || "?";
  return `<span class="rating-badge ${cls}">${label}</span>`;
}

// Masonry layout: tiles are absolutely positioned into the shortest
// column, with heights reserved from each post's aspect ratio (the API
// already sends width/height) — so the grid never reflows as images load.
const GRID_GAP = 10;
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
    item.onclick = () => viewPost(post.id);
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
      // Videos show their thumbnail; play the video on hover in a floating preview
      let hoverVideo = null;
      item.onmouseenter = () => {
        if (hoverVideo) return;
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

    // Video badge (top-right) + audio warning (top-left, next to rating)
    if (isVideo(post)) {
      const vBadge = document.createElement("span");
      vBadge.className = "item-video-badge";
      vBadge.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
      vBadge.title = "Video";
      item.appendChild(vBadge);

      const aBadge = document.createElement("span");
      aBadge.className = "item-audio-badge";
      aBadge.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>`;
      aBadge.title = "Contains audio";
      item.appendChild(aBadge);
    }

    // Rating badge (top-left, booru convention)
    const badge = document.createElement("span");
    badge.className = `item-rating ${ratingClass(post.rating)}`;
    badge.textContent = post.rating || "?";
    item.appendChild(badge);

    // Hover overlay: tags + post id
    const overlay = document.createElement("div");
    overlay.className = "item-overlay";
    const tagsDiv = document.createElement("div");
    tagsDiv.className = "item-tags";
    tagsDiv.textContent = post.tags
      .slice(0, 5)
      .map((t) => t.name)
      .join(", ");
    overlay.appendChild(tagsDiv);
    const idDiv = document.createElement("span");
    idDiv.className = "item-id";
    idDiv.textContent = `#${post.id}`;
    overlay.appendChild(idDiv);
    item.appendChild(overlay);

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

// Zoom and pan for post detail images
let zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };

function setupZoomPan() {
  const wrap = document.getElementById("zoomable-wrap");
  const img = document.getElementById("zoomable-img");
  if (!wrap || !img) return;

  // Prevent native image drag
  img.addEventListener("dragstart", (e) => e.preventDefault());

  // Scroll to zoom
  wrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.9 : 1.1;
    zoomState.scale = Math.max(0.5, Math.min(5, zoomState.scale * delta));
    updateZoomTransform(img);
  });

  // Drag to pan
  wrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    zoomState.isDragging = true;
    zoomState.startX = e.clientX - zoomState.x;
    zoomState.startY = e.clientY - zoomState.y;
    img.style.cursor = "grabbing";
  });

  wrap.addEventListener("mousemove", (e) => {
    if (!zoomState.isDragging) return;
    e.preventDefault();
    zoomState.x = e.clientX - zoomState.startX;
    zoomState.y = e.clientY - zoomState.startY;
    updateZoomTransform(img);
  });

  wrap.addEventListener("mouseup", () => {
    zoomState.isDragging = false;
    img.style.cursor = zoomState.scale > 1 ? "grab" : "zoom-in";
  });

  wrap.addEventListener("mouseleave", () => {
    zoomState.isDragging = false;
    img.style.cursor = zoomState.scale > 1 ? "grab" : "zoom-in";
  });

  // Double-click to reset
  wrap.addEventListener("dblclick", (e) => {
    e.preventDefault();
    e.stopPropagation();
    zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };
    updateZoomTransform(img);
  });
}

function updateZoomTransform(img) {
  img.style.transform = `translate(${zoomState.x}px, ${zoomState.y}px) scale(${zoomState.scale})`;
  img.classList.toggle("zoomed", zoomState.scale > 1);
  img.style.cursor = zoomState.scale > 1 ? "grab" : "zoom-in";
}

// Fullscreen viewer — the image fits the window exactly, aspect preserved,
// never stretched or cropped. Click or Esc exits.
function openFullscreen(postId) {
  const post = currentPosts.find((p) => p.id === postId);
  if (!post) return;
  closeFullscreen();

  const viewer = document.createElement("div");
  viewer.id = "fullscreen-viewer";
  viewer.className = "fullscreen-viewer";
  viewer.onclick = closeFullscreen;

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
  hint.textContent = "Click or Esc to exit";
  viewer.appendChild(hint);

  document.body.appendChild(viewer);
  document.body.style.overflow = "hidden";
}

function closeFullscreen() {
  const viewer = document.getElementById("fullscreen-viewer");
  if (viewer) viewer.remove();
  document.body.style.overflow = "";
}

// Post detail
let currentPostId = null;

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

  const artistTags = post.tags
    .filter(isArtistTag)
    .map(
      (t) =>
        `<span class="tag-item artist" onclick="searchTag('${escHtml(t.name)}')">${escHtml(t.name)}</span>`,
    )
    .join("");
  const otherTags = post.tags
    .filter((t) => !isArtistTag(t))
    .map(
      (t) =>
        `<span class="tag-item" onclick="searchTag('${escHtml(t.name)}')">${escHtml(t.name)}${t.confidence ? `<span class="confidence">${(t.confidence * 100).toFixed(0)}%</span>` : ""}</span>`,
    )
    .join("");

  const mediaHtml = isVideo(post)
    ? `<video src="/api/images/${escHtml(post.hash)}" controls autoplay loop muted playsinline></video>`
    : `<div class="post-image-wrap" onclick="openFullscreen(${post.id})" title="Click for fullscreen">
         <img src="/api/images/${escHtml(post.hash)}" alt="${escHtml(post.filename)}">
       </div>`;

  postContent.innerHTML = `
    <div class="post-image-container">
      ${isVideo(post) ? `<video src="/api/images/${escHtml(post.hash)}" controls autoplay loop muted playsinline></video>` : `<div class="zoomable-wrap" id="zoomable-wrap">
        <img src="/api/images/${escHtml(post.hash)}" alt="${escHtml(post.filename)}" id="zoomable-img" title="Scroll to zoom • Drag to pan">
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
          <div class="info-item">
            <span class="info-label">Rating</span>
            <span class="info-value">${ratingBadge(post.rating)} ${post.rating ? post.rating.toUpperCase() : "Unknown"}</span>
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
          <button class="action-btn" onclick="openFullscreen(${post.id})">⛶ Fullscreen</button>
        </div>
        <div id="post-pools" class="post-pools"></div>
        <button class="delete-btn" onclick="deletePost(${post.id})">Delete Post</button>
      </div>
      <div class="post-tags">
        <h3>Tags (${post.tags.length})</h3>
        <div class="tag-list">${otherTags || "<em>No tags</em>"}</div>
      </div>
      <div class="post-related">
        <h3>Related Posts</h3>
        <div id="related-grid" class="related-grid"><em class="hint">Loading...</em></div>
      </div>
    </div>
  `;

  // Load related posts based on first few tags
  loadRelatedPosts(post);
}

async function loadRelatedPosts(post) {
  const grid = document.getElementById("related-grid");
  if (!grid || post.tags.length === 0) {
    if (grid) grid.innerHTML = "<em class='hint'>No tags to find related posts</em>";
    return;
  }

  try {
    // Use first 2-3 tags to find similar posts
    const queryTags = post.tags.slice(0, 3).map(t => t.name).join(" ");
    const data = await api(`/api/posts?query=${encodeURIComponent(queryTags)}&limit=9`);

    // Filter out the current post
    const related = data.posts.filter(p => p.id !== post.id).slice(0, 8);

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
    goHome();
    loadPosts(1, true);
  } catch (e) {
    alert(`Failed to delete: ${e.message}`);
  }
}

// Search
function handleSearch(e) {
  e.preventDefault();
  currentQuery = searchInput.value.trim();
  // Keep the URL in sync without spamming history (replaceState, not pushState)
  history.replaceState({}, "", galleryUrl());
  loadPosts(1, true);
}

function searchTag(tag) {
  searchInput.value = tag;
  currentQuery = tag;
  history.replaceState({}, "", galleryUrl());
  goHome();
  loadPosts(1, true);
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
    alert("No posts available");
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

async function handleFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    await uploadFile(file);
  }
}

async function uploadFile(file) {
  const item = document.createElement("div");
  item.className = "upload-item";
  item.innerHTML = `
    <span>${escHtml(file.name)}</span>
    <div class="progress-bar"><div class="progress-fill" style="width:0%"></div></div>
    <span class="status">Uploading...</span>
  `;
  uploadProgress.prepend(item);

  const formData = new FormData();
  formData.append("file", file);

  try {
    const res = await fetch("/api/posts", {
      method: "POST",
      body: formData,
    });

    const fill = item.querySelector(".progress-fill");
    const status = item.querySelector(".status");

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error);
    }

    fill.style.width = "100%";
    status.textContent = "Done";
    status.className = "status done";

    // Refresh gallery
    loadPosts(1, true);
  } catch (e) {
    const fill = item.querySelector(".progress-fill");
    const status = item.querySelector(".status");
    fill.style.width = "100%";
    fill.style.background = "var(--danger)";
    status.textContent = e.message;
    status.className = "status error";
  }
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
function setupRatingFilter() {
  document.querySelectorAll(".rating-btn").forEach((btn) => {
    btn.onclick = () => setRatingFilter(btn.dataset.rating);
  });
}

function setRatingFilter(rating) {
  if (currentRating === rating) return;
  currentRating = rating;
  document.querySelectorAll(".rating-btn").forEach((btn) => {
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
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    switch (e.key) {
      case "/":
        e.preventDefault();
        searchInput.focus();
        searchInput.select();
        break;
      case "Escape":
        if (document.getElementById("fullscreen-viewer")) {
          closeFullscreen();
        } else if (postView.style.display !== "none" || poolView.style.display !== "none" || readerView.style.display !== "none") {
          goHome();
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
        }
        break;
      case "ArrowRight":
        if (readerView.style.display !== "none") {
          e.preventDefault();
          readerNext();
        }
        break;
      case "ArrowUp":
        if (postView.style.display !== "none" && currentPosts.length) {
          e.preventDefault();
          navPost(-1);
        }
        break;
      case "ArrowDown":
        if (postView.style.display !== "none" && currentPosts.length) {
          e.preventDefault();
          navPost(1);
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
function showImportDropdown() {
  const dropdown = document.getElementById("import-dropdown");
  dropdown.style.display = "block";
  // Close on click outside
  setTimeout(() => {
    document.addEventListener("click", closeImportDropdownOutside, { once: true });
  }, 0);
}

function hideImportDropdown() {
  document.getElementById("import-dropdown").style.display = "none";
}

function closeImportDropdownOutside(e) {
  const dropdown = document.getElementById("import-dropdown");
  const btn = document.getElementById("import-btn");
  if (!dropdown.contains(e.target) && !btn.contains(e.target)) {
    hideImportDropdown();
  }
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
  // Update active state
  document.querySelectorAll(".mobile-nav-item").forEach((item) => {
    item.classList.remove("active");
  });
  event.target.closest(".mobile-nav-item").classList.add("active");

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

function showMobileMenu() {
  // Simple menu for mobile - could be expanded to a full drawer
  const actions = [
    { label: "Theme: " + (darkMode ? "Dark" : "Light"), action: toggleTheme },
    { label: "Import", action: () => showE621Modal() },
    { label: "Sync e621", action: refreshE621 },
  ];

  const choice = prompt(
    "Menu:\n" +
      actions.map((a, i) => `${i + 1}. ${a.label}`).join("\n") +
      "\n\nEnter number:",
    "1",
  );

  if (choice && actions[parseInt(choice) - 1]) {
    actions[parseInt(choice) - 1].action();
  }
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

    if (job.status !== "running") {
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
  document.getElementById("import-status-text").textContent =
    job.status === "running" ? "Importing from e621..." : `Import ${job.status}`;
}

// Check for a running import on page load (in case user refreshed mid-import)
async function checkImportStatus() {
  try {
    // Try to find any running job — the API doesn't have a "list jobs" endpoint,
    // so we'll check the last known job ID from localStorage, or skip if none.
    const lastJobId = localStorage.getItem("lastE621JobId");
    if (!lastJobId) return;

    const job = await api(`/api/e621/jobs/${lastJobId}`);
    if (job.status === "running") {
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
        if (j.status !== "running") {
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

// ---- Sync button (refresh gallery from e621) ----
async function refreshE621() {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = true;
  btn.textContent = "⟳ Syncing...";

  try {
    // Re-fetch the latest posts from the API (which may have just finished an import)
    await loadPosts(1, true);
    updateTagFilterBar();
    btn.textContent = "⟳ Synced";
    setTimeout(() => {
      btn.textContent = "⟳ Sync";
      btn.disabled = false;
    }, 1200);
  } catch (e) {
    btn.textContent = "⟳ Error";
    setTimeout(() => {
      btn.textContent = "⟳ Sync";
      btn.disabled = false;
    }, 2000);
  }
}
