# Booru Feature Enhancements

## New Features Added (December 2026)

### 1. **Multi-file Upload** ✅
- Drag & drop multiple images at once
- Batch processing with individual progress bars
- Files are uploaded sequentially to avoid overwhelming the server

### 2. **Image Zoom & Pan** ✅
- **Scroll to zoom** — mouse wheel zooms in/out (0.5x to 5x)
- **Drag to pan** — click and drag when zoomed in
- **Double-click to reset** — instantly return to 100% view
- Visual feedback: cursor changes, smooth transitions
- Zoom controls appear on hover (bottom-right corner)

### 3. **Dark/Light Theme Toggle** ✅
- Toggle button (◐) in header
- Persists preference in localStorage
- Light mode uses softer backgrounds and adjusted colors
- All components adapt to theme

### 4. **Related Posts** ✅
- Shows 8 related posts on detail page based on shared tags
- Uses first 3 tags to find similar content
- Thumbnail grid with click-to-view
- Hover effects and lazy loading

### 5. **Import Dropdown Menu** ✅
- New "Import ▾" button in header
- Dropdown shows available importers:
  - **e621** — fully functional (tags, favorites, pools)
  - **Danbooru** — coming soon
  - **Safebooru** — coming soon  
  - **Gelbooru** — coming soon
- Click outside to close
- Icons and descriptions for each source

## Technical Details

### CSS Changes
- Added light theme variables (`body.light-mode`)
- Zoom/pan wrapper styles with transform support
- Dropdown menu styling with hover states
- Related posts grid (4-column layout)
- Smooth transitions and cursor feedback

### JavaScript Additions
- `toggleTheme()` / `restoreThemePreference()` — theme management
- `setupZoomPan()` — zoom and pan event handlers
- `loadRelatedPosts()` — fetch similar posts by tags
- `showImportDropdown()` / `hideImportDropdown()` — menu control
- Zoom state tracking (scale, position, drag)

### HTML Structure
- Import dropdown menu with disabled items for future sources
- Theme toggle button in header
- Related posts section in post sidebar
- Zoomable image wrapper with title hints

## Usage

### Zoom & Pan
1. Open any post detail page
2. Scroll mouse wheel to zoom (0.5x – 5x)
3. Click and drag to pan when zoomed
4. Double-click to reset zoom
5. Click image to open fullscreen viewer

### Theme Toggle
1. Click the ◐ button in the header
2. Preference saved automatically
3. Persists across sessions

### Related Posts
1. View any post with tags
2. Scroll to "Related Posts" section in sidebar
3. Click any thumbnail to view that post

### Import Dropdown
1. Click "Import ▾" in header
2. Select "e621" to open import dialog
3. Other sources marked as "Coming soon"

## Future Enhancements
- Implement Danbooru, Safebooru, Gelbooru importers
- Add batch tag editing for multiple posts
- Tag favorites/starred posts (personal collection)
- Export tags as JSON for backup
- Post comments/notes system
- Tag statistics and growth charts
- Recent uploads chronological view

## Testing
- All features tested on Windows 11
- Server restart required to see changes
- Test with multiple posts and tags
- Verify theme persistence in localStorage
- Check zoom/pan works on various image sizes