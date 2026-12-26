/**
 * @name Volání funkce vybrané podle vstupu
 * @description Jméno jako „constructor“ má každý objekt, takže se zavolá jiná
 *              funkce, nebo volání skončí chybou. Funkci je potřeba vybrat z
 *              Map, nebo ověřit přes Object.hasOwn().
 * @kind path-problem
 * @problem.severity error
 * @security-severity 7.5
 * @precision high
 * @id cloudflare/unvalidated-call
 * @tags security
 *       external/cwe/cwe-754
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.UnvalidatedDynamicMethodCallQuery
import UnvalidatedDynamicMethodCallFlow::PathGraph

from UnvalidatedDynamicMethodCallFlow::PathNode source, UnvalidatedDynamicMethodCallFlow::PathNode sink
where UnvalidatedDynamicMethodCallFlow::flowPath(source, sink)
select sink.getNode(), source, sink, "Volanou funkci vybírá $@ a může to být i něco jiného než zamýšlená funkce.", source.getNode(),
  "vstup z internetu"
