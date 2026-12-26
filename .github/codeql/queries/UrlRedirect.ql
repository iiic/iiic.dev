/**
 * @name Přesměrování na adresu ze vstupu
 * @description Odkaz na tento web může návštěvníka odvést na podvodnou stránku.
 *              Cíl přesměrování je potřeba ověřit nebo vybrat ze seznamu.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 6.1
 * @precision high
 * @id cloudflare/url-redirect
 * @tags security
 *       external/cwe/cwe-601
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.ServerSideUrlRedirectQuery

module Flow = TaintTracking::Global<Deeper<ServerSideUrlRedirectConfig>>;

import Flow::PathGraph

from Flow::PathNode source, Flow::PathNode sink
where Flow::flowPath(source, sink)
select sink.getNode(), source, sink, "Cíl přesměrování určuje $@.", source.getNode(),
  "vstup z internetu"
