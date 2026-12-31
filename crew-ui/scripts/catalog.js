
let catalogController;
function mountCatalogController() {
  if (catalogController) return catalogController;
  /*__CATALOG__*/
  catalogController = createCatalogController({
    root: document.querySelector('#catalog'),
    mountCatalog,
    presentCatalog,
    isActive: catalogView,
    readContext: () => ({events: all, purpose: files.purpose?.text ?? '', etendo, clock}),
    readGroup: () => new URLSearchParams(location.hash.slice(1)).get('group'),
    navigateGroup: key => { location.hash = 'view=crew&group=' + key; },
    fetch,
    schedule: (callback, ms) => setInterval(callback, ms),
    helpers: {element, mascot, icon, parseMarkdown, buildMarkdown},
  });
  return catalogController;
}
