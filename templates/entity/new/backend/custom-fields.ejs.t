---
to: "<%= outputPaths.customFields %>"
skip_if: "<%= !outputPaths.customFields %>"
force: true
---
<%- generatedBanner %>
<%- customFieldFile %>
