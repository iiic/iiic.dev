/**
 * @name Vstup vypsaný do HTML
 * @description Vstup vypsaný do stránky bez ošetření může spustit skript v prohlížeči
 *              návštěvníka. Text je potřeba převést na entity.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 7.8
 * @precision high
 * @id cloudflare/reflected-xss
 * @tags security
 *       external/cwe/cwe-079
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.ReflectedXssQuery

module Flow = TaintTracking::Global<Deeper<ReflectedXssConfig>>;

import Flow::PathGraph

from Flow::PathNode source, Flow::PathNode sink
where Flow::flowPath(source, sink)
select sink.getNode(), source, sink, "Do HTML se vypisuje $@.", source.getNode(),
  "vstup z internetu"
