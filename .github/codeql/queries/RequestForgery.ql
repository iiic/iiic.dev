/**
 * @name Požadavek na adresu ze vstupu
 * @description Kdo určí stahovanou adresu, může server poslat, kam sám nesmí,
 *              nebo z něj vylákat tajný klíč. Adresu je potřeba ověřit nebo vybrat ze seznamu.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 9.1
 * @precision high
 * @id cloudflare/request-forgery
 * @tags security
 *       external/cwe/cwe-918
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.RequestForgeryQuery

module Flow = TaintTracking::Global<Deeper<RequestForgeryConfig>>;

import Flow::PathGraph

from Flow::PathNode source, Flow::PathNode sink
where Flow::flowPath(source, sink)
select sink.getNode(), source, sink, "Stahovanou adresu určuje $@.", source.getNode(),
  "vstup z internetu"
