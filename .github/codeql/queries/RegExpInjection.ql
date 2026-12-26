/**
 * @name Regulární výraz složený ze vstupu
 * @description Vstup může změnit význam regulárního výrazu nebo ho zpomalit
 *              tak, že požadavek nedoběhne. Zvláštní znaky je potřeba ošetřit.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 7.5
 * @precision high
 * @id cloudflare/regexp-injection
 * @tags security
 *       external/cwe/cwe-730
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.RegExpInjectionQuery

module Flow = TaintTracking::Global<Deeper<RegExpInjectionConfig>>;

import Flow::PathGraph

from Flow::PathNode source, Flow::PathNode sink
where Flow::flowPath(source, sink)
select sink.getNode(), source, sink, "Regulární výraz obsahuje $@.", source.getNode(),
  "vstup z internetu"
