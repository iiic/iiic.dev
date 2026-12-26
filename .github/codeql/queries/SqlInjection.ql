/**
 * @name SQL dotaz složený ze vstupu
 * @description Kdo ovlivní text SQL dotazu, může číst i měnit celou databázi.
 *              Hodnoty patří do dotazu přes bind().
 * @kind path-problem
 * @problem.severity error
 * @security-severity 8.8
 * @precision high
 * @id cloudflare/sql-injection
 * @tags security
 *       external/cwe/cwe-089
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.SqlInjectionQuery

module Flow = TaintTracking::Global<Deeper<SqlInjectionConfig>>;

import Flow::PathGraph

from Flow::PathNode source, Flow::PathNode sink
where Flow::flowPath(source, sink)
select sink.getNode(), source, sink, "Text SQL dotazu obsahuje $@.", source.getNode(),
  "vstup z internetu"
