// Worker script that prefetches a package and reports what its own handler sees.
self.init = (pw) => {
  pw.package("prefetched", ({ content }) => {
    if (content !== null) pw.fire("worker-got", Array.isArray(content) ? content.length : -1);
  });
  pw.on("prefetch", (url) => pw.fetchPackage("prefetched", url, { as: "json" }));
};
