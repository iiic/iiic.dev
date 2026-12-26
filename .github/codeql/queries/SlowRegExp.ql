/**
 * @name Pomalý regulární výraz nad vstupem
 * @description U úmyslně připraveného textu roste čas s druhou mocninou délky
 *              a požadavek překročí povolený čas. Pomůže přesnější výraz, nebo limit délky před ním.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 7.5
 * @precision high
 * @id cloudflare/slow-regexp
 * @tags security
 *       external/cwe/cwe-1333
 */

import javascript
import CloudflarePages
import semmle.javascript.security.regexp.PolynomialReDoSCustomizations::PolynomialReDoS

/**
 * Sledování jako v pravidle js/polynomial-redos. To ale vynechává vstup, který do funkce vrátila jiná funkce
 * (`await limitedText( request, limit )`), a tak tady čte těla požadavků celé API.
 */
module SlowRegExpConfig implements DataFlow::ConfigSig {
  predicate isSource(DataFlow::Node node) { node instanceof InternetInput }

  predicate isSink(DataFlow::Node node) { node instanceof Sink }

  predicate isBarrier(DataFlow::Node node) {
    node instanceof Sanitizer or
    node = DataFlow::MakeBarrierGuard<BarrierGuard>::getABarrierNode()
  }
}

module SlowRegExpFlow = TaintTracking::Global<Deeper<SlowRegExpConfig>>;

import SlowRegExpFlow::PathGraph

from
  SlowRegExpFlow::PathNode source, SlowRegExpFlow::PathNode sink, Sink use,
  PolynomialBackTrackingTerm term
where
  SlowRegExpFlow::flowPath(source, sink) and
  use = sink.getNode() and
  term = use.getRegExp()
select use.getHighlight(), source, sink,
  "$@ čte $@. Text s mnoha opakováními „" + term.getPumpString() + "“ mu trvá dlouho.", term,
  "Regulární výraz", source.getNode(), "vstup z internetu"
