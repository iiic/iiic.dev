/**
 * @name Zápis do společného předka objektů
 * @description Jméno vlastnosti „__proto__“ vede na společného předka všech
 *              objektů a zápis tam změní chování celého programu. Pro jména
 *              ze vstupu je potřeba použít Map.
 * @kind path-problem
 * @problem.severity error
 * @security-severity 6.1
 * @precision high
 * @id cloudflare/prototype-pollution
 * @tags security
 *       external/cwe/cwe-1321
 */

import javascript
import CloudflarePages
import semmle.javascript.security.dataflow.PrototypePollutingAssignmentQuery as Standard

/**
 * Sledování jako v pravidle js/prototype-polluting-assignment, jen i se vstupem, který vrátila jiná funkce (viz SlowRegExp.ql).
 * Skládání textu bere CodeQL jako ochranu, a tělo požadavku se tu skládá po částech. Vstupem je proto i výsledek JSON.parse().
 */
module PollutionConfig implements DataFlow::StateConfigSig {
  class FlowState = Standard::PrototypePollutingAssignmentConfig::FlowState;

  predicate isSource(DataFlow::Node node, FlowState state) {
    (
      node instanceof InternetInput
      or
      isApi(node) and node = any(JsonParserCall parse).getOutput()
    ) and
    state = Standard::FlowState::taint()
  }

  predicate isSink(DataFlow::Node node, FlowState state) {
    Standard::PrototypePollutingAssignmentConfig::isSink(node, state)
  }

  predicate isBarrier(DataFlow::Node node) {
    Standard::PrototypePollutingAssignmentConfig::isBarrier(node)
  }

  predicate isBarrier(DataFlow::Node node, FlowState state) {
    Standard::PrototypePollutingAssignmentConfig::isBarrier(node, state)
  }

  predicate isBarrierOut(DataFlow::Node node, FlowState state) {
    Standard::PrototypePollutingAssignmentConfig::isBarrierOut(node, state)
  }

  predicate isAdditionalFlowStep(
    DataFlow::Node node1, FlowState state1, DataFlow::Node node2, FlowState state2
  ) {
    Standard::PrototypePollutingAssignmentConfig::isAdditionalFlowStep(node1, state1, node2, state2)
  }

  int accessPathLimit() { result = 4 }
}

module PollutionFlow = DataFlow::GlobalWithState<PollutionConfig>;

import PollutionFlow::PathGraph

from PollutionFlow::PathNode source, PollutionFlow::PathNode sink
where PollutionFlow::flowPath(source, sink)
select sink.getNode(), source, sink,
  "Zápis může změnit Object.prototype, jméno vlastnosti určuje $@.", source.getNode(),
  "vstup z internetu"
