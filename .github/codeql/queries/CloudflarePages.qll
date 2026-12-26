/**
 * [2026-12-26] Popis Cloudflare Pages Functions pro CodeQL. CodeQL toto prostředí nezná: neví, že funkce dostává požadavek
 * návštěvníka, ani že `env.DB` je databáze. API navíc vybírá obslužné funkce z tabulek (`handlers[ key ]( … )`) a těmi analýza
 * neprojde, takže by vynechala třetinu kódu, třeba celé přihlašování. Tato knihovna obojí doplňuje, chyby pak hledají pravidla
 * samotného CodeQL (soubory .ql v této složce).
 *
 * Že všechno funguje, ověří po každém běhu úmyslné chyby v ../control/. Popis je v .site-checks/README.md, sekce „CodeQL“.
 */

import javascript
private import semmle.javascript.security.dataflow.ReflectedXssCustomizations
private import semmle.javascript.security.dataflow.RequestForgeryCustomizations
private import semmle.javascript.security.dataflow.ServerSideUrlRedirectCustomizations
private import semmle.javascript.security.dataflow.SqlInjectionCustomizations

/** Kód API a soubory s úmyslnými chybami. */
predicate isApi(DataFlow::Node node) {
  node.getFile().getRelativePath().regexpMatch("(functions|\\.github/codeql/control)/.*")
}

/* ---------- sledování dat ---------- */

/**
 * Nastavení pravidla CodeQL, které sleduje i data zabalená až ve čtyřech objektech, polích nebo mapách. CodeQL jich
 * v JavaScriptu sleduje jen dva, kvůli rychlosti, a tak mu unikne třeba podpis v `{ ok, parsed: { keyId } }`.
 */
module Deeper<DataFlow::ConfigSig Standard> implements DataFlow::ConfigSig {
  predicate isSource = Standard::isSource/1;

  predicate isSink = Standard::isSink/1;

  predicate isBarrier = Standard::isBarrier/1;

  predicate isBarrierOut = Standard::isBarrierOut/1;

  predicate isAdditionalFlowStep = Standard::isAdditionalFlowStep/2;

  int accessPathLimit() { result = 4 }
}

/* ---------- vstup z internetu ---------- */

/** Parametr nebo vlastnost daného jména: `( request )`, `{ request }`, `context.request`. */
private DataFlow::SourceNode named(string name) {
  isApi(result) and
  (
    result.(DataFlow::ParameterNode).getName() = name or
    result.(DataFlow::PropRead).getPropertyName() = name
  )
}

/** Stažení z internetu: `fetch( … )`, `fetchImpl( … )`, `context.fetch( … )`. Vlastní soubory webu (`env.ASSETS`) ne. */
private class Download extends DataFlow::CallNode {
  Download() {
    isApi(this) and
    (
      this = DataFlow::globalVarRef("fetch").getACall() or
      this.getCalleeName() = ["fetch", "fetchImpl"]
    ) and
    not exists(Expr receiver | receiver = this.getReceiver().asExpr() |
      [receiver.(PropAccess).getPropertyName(), receiver.(VarAccess).getName()].toLowerCase() =
        "assets"
    )
  }
}

/** Požadavek návštěvníka nebo odpověď cizího serveru, i ve funkci, která je dostane pod jiným jménem. */
private DataFlow::SourceNode message(DataFlow::TypeTracker t) {
  t.start() and result = named("request")
  or
  t.startInPromise() and result instanceof Download
  or
  exists(DataFlow::TypeTracker t2 | result = message(t2).track(t2, t))
}

/** Adresa, hlavičky, tělo a části adresy podle jména souboru (`[id].js`). */
class InternetInput extends Http::RequestInputAccess {
  string kind;

  InternetInput() {
    exists(DataFlow::SourceNode message | message = message(DataFlow::TypeTracker::end()) |
      this = message.getAPropertyRead("url") and kind = "url"
      or
      this = message.getAPropertyRead("body") and kind = "body"
      or
      this = message.getAMethodCall(["arrayBuffer", "blob", "bytes", "formData", "json", "text"]) and
      kind = "body"
    )
    or
    this = named("headers").getAMethodCall("get") and kind = "header"
    or
    this = named("parameters").getAMethodCall() and kind = "parameter"
    or
    exists(DataFlow::ParameterNode event | exists(event.getAPropertyRead("request")) |
      this = event.getAPropertyRead("params") and kind = "parameter"
    )
  }

  override string getKind() { result = kind }

  override Http::RouteHandler getRouteHandler() { none() }
}

/** Čtení těla po částech (`getReader()`, `read()`) a polí formuláře (`get()`). */
private class BodyStep extends TaintTracking::SharedTaintStep {
  override predicate step(DataFlow::Node pred, DataFlow::Node succ) {
    exists(DataFlow::MethodCallNode call | isApi(call) and pred = call.getReceiver() and succ = call |
      call.getMethodName() = ["getReader", "read", "get", "getAll"]
    )
  }
}

/** Cesta v adrese: `new URL( vstup ).pathname`. CodeQL sám sleduje jen dotaz za otazníkem. */
private class UrlPathStep extends DataFlow::SharedFlowStep {
  override predicate storeStep(DataFlow::Node pred, DataFlow::SourceNode succ, string prop) {
    exists(DataFlow::NewNode url | url = DataFlow::globalVarRef("URL").getAnInstantiation() |
      isApi(url) and pred = url.getArgument(0) and succ = url and prop = ["pathname", "href"]
    )
  }
}

/* ---------- funkce vybrané z tabulky ---------- */

/** Funkce uložená v objektu nebo poli v daném souboru. */
private DataFlow::FunctionNode tableFunction(File file) {
  exists(DataFlow::Node value | value.getFile() = file and result = value.getAFunctionValue() |
    value = any(DataFlow::ObjectLiteralNode table).getAPropertyWrite().getRhs()
    or
    value = any(DataFlow::ArrayCreationNode table).getAnElement()
  )
}

/** Volání, u kterého CodeQL neví, co se volá: `handlers[ key ]( … )`, `map.get( key )( … )`, `for ( const [ , handler ] of ROUTES )`. */
private class TableCall extends DataFlow::CallNode {
  TableCall() {
    isApi(this) and
    not exists(this.getACallee()) and
    exists(DataFlow::SourceNode callee | callee.flowsTo(this.getCalleeNode()) |
      callee instanceof DataFlow::PropRead and
      not exists(callee.(DataFlow::PropRead).getPropertyName())
      or
      callee.(DataFlow::MethodCallNode).getMethodName() = "get"
      or
      not this instanceof DataFlow::MethodCallNode and
      callee.(DataFlow::PropRead).getPropertyName() != "fetch"
    )
  }
}

/** Zavolat se může kterákoli funkce z tabulek v souboru: každá dostane argumenty volání a její výsledek je výsledkem volání. */
private class TableCallStep extends DataFlow::SharedFlowStep {
  override predicate step(DataFlow::Node pred, DataFlow::Node succ) {
    exists(TableCall call, DataFlow::FunctionNode function |
      function = tableFunction(call.getFile())
    |
      exists(int i | pred = call.getArgument(i) and succ = function.getParameter(i))
      or
      pred = function.getAReturn() and succ = call
    )
  }
}

/* ---------- nebezpečná místa ---------- */

/** Text SQL dotazu pro databázi D1. Hodnoty předané přes `bind()` jsou v pořádku. */
private class DatabaseQuery extends SqlInjection::Sink {
  DatabaseQuery() {
    exists(DataFlow::MethodCallNode call, Expr receiver |
      isApi(call) and this = call.getArgument(0) and receiver = call.getReceiver().asExpr()
    |
      call.getMethodName() = "prepare"
      or
      call.getMethodName() = "exec" and
      [receiver.(PropAccess).getPropertyName(), receiver.(VarAccess).getName()].toLowerCase() = "db"
    )
  }
}

/** Stahovaná adresa. Obyčejné `fetch()` zná CodeQL sám. */
private class DownloadedAddress extends RequestForgery::Sink {
  DownloadedAddress() {
    exists(Download call | not call instanceof ClientRequest and this = call.getArgument(0))
  }

  override DataFlow::Node getARequest() { result = this }

  override string getKind() { result = "URL" }
}

/** Cíl přesměrování: `Response.redirect()` a hlavička Location. */
private class RedirectTarget extends ServerSideUrlRedirect::Sink {
  RedirectTarget() {
    isApi(this) and
    (
      this = DataFlow::globalVarRef("Response").getAMemberCall("redirect").getArgument(0)
      or
      this = any(DataFlow::PropWrite header | header.getPropertyName() = "Location").getRhs()
      or
      exists(DataFlow::MethodCallNode call | call.getMethodName() = ["append", "set"] |
        call.getArgument(0).getStringValue().toLowerCase() = "location" and
        this = call.getArgument(1)
      )
    )
  }
}

/** HTML vložené do stránky přes HTMLRewriter (`{ html: true }`). */
private class RewrittenHtml extends ReflectedXss::Sink {
  RewrittenHtml() {
    exists(DataFlow::MethodCallNode call | isApi(call) and this = call.getArgument(0) |
      call.getMethodName() =
        ["after", "append", "before", "prepend", "replace", "setInnerContent"] and
      call.getOptionArgument(1, "html").mayHaveBooleanValue(true)
    )
  }
}
