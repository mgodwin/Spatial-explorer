# Reads config/routes.rb (and files it pulls in with `draw`) WITHOUT running it: walks the
# Prism AST of the routing DSL and prints [{verb, path, controller, action, file, line}] as
# JSON. Covers namespace / scope / resources / resource / member / collection / verbs /
# match / with_options / root / draw. Anything else is skipped (and counted).
require 'prism'
require 'json'

ROOT = ARGV[0] || '.'
$out = []
$skipped = Hash.new(0)

def camel(s) = s.to_s.split('/').map { |p| p.split('_').map(&:capitalize).join }.join('::')
def plural(s)
  s = s.to_s
  return s if s.end_with?('s') && !s.end_with?('ss')
  return s[0..-2] + 'ies' if s.end_with?('y') && !%w[a e i o u].include?(s[-2])
  s.end_with?('ss', 'sh', 'ch', 'x') ? s + 'es' : s + 's'
end
def singular(s)
  s = s.to_s
  return s[0..-4] + 'y' if s.end_with?('ies')
  return s[0..-3] if s.end_with?('sses', 'shes', 'ches', 'xes', 'uses')
  s.end_with?('s') && !s.end_with?('ss') ? s[0..-2] : s
end

def val(n)
  case n
  when Prism::SymbolNode then n.unescaped
  when Prism::StringNode then n.unescaped
  when Prism::ArrayNode then n.elements.map { |e| val(e) }
  when Prism::TrueNode then true
  when Prism::FalseNode then false
  when Prism::NilNode then nil
  when Prism::IntegerNode then n.value
  else :dynamic
  end
end

def args_of(call)
  pos = []
  opts = {}
  (call.arguments&.arguments || []).each do |a|
    if a.is_a?(Prism::KeywordHashNode) || a.is_a?(Prism::HashNode)
      a.elements.each { |el| opts[val(el.key).to_s] = val(el.value) if el.respond_to?(:key) }
    else
      pos << val(a)
    end
  end
  [pos, opts]
end

def join(*ps) = ('/' + ps.flatten.compact.map { |p| p.to_s.sub(%r{^/}, '').sub(%r{/$}, '') }.reject(&:empty?).join('/')).gsub(%r{/+}, '/')

# ctx: path, mod (array), res (current resource: {name, ctrl, singular, member_path, nested_path}), mode (:member/:collection/nil), opts (with_options)
def emit(verb, path, ctrl, action, file, line)
  $out << { verb: verb.to_s.upcase, path: path.sub(%r{\(\.:format\)$}, ''), controller: ctrl, action: action.to_s, file: file, line: line }
end

def ctrl_name(mod, ctrl)
  return nil unless ctrl
  ctrl = ctrl.to_s
  parts = ctrl.start_with?('/') ? [ctrl[1..]] : [*mod, ctrl]
  camel(parts.join('/')) + 'Controller'
end

def walk(nodes, ctx, file)
  nodes.each { |n| visit(n, ctx, file) }
end

def body(call) = call.block&.body&.body || []

def actions_for(only, except, all)
  acts = all
  acts &= Array(only).map(&:to_s) if only && only != :dynamic
  acts -= Array(except).map(&:to_s) if except && except != :dynamic
  acts
end

def visit(n, ctx, file)
  case n
  when Prism::CallNode then nil
  when Prism::StatementsNode then return walk(n.body, ctx, file)
  when Prism::IfNode, Prism::UnlessNode
    walk(n.statements&.body || [], ctx, file)
    return
  else return
  end
  return unless n.receiver.nil?
  pos, opts = args_of(n)
  opts = (ctx[:opts] || {}).merge(opts)
  line = n.location.start_line
  name = n.name
  case name
  when :draw
    f = File.join(ROOT, 'config/routes', "#{pos[0]}.rb")
    walk(Prism.parse_file(f).value.statements.body, ctx, f.sub("#{ROOT}/", '')) if File.exist?(f)
  when :namespace
    ns = pos[0].to_s
    path = opts.key?('path') ? opts['path'].to_s : ns
    mod = opts.key?('module') ? opts['module'].to_s : ns
    walk(body(n), ctx.merge(path: join(ctx[:path], path), mod: [*ctx[:mod], mod].reject(&:empty?), opts: ctx[:opts]), file)
  when :scope
    path = pos[0].is_a?(String) ? pos[0] : (opts['path'].is_a?(String) ? opts['path'] : nil)
    mod = opts['module'].is_a?(String) || opts['module'].is_a?(Symbol) ? [*ctx[:mod], opts['module'].to_s] : ctx[:mod]
    walk(body(n), ctx.merge(path: join(ctx[:path], path), mod: mod), file)
  when :with_options, :constraints, :defaults, :concern
    return if name == :concern
    walk(body(n), ctx.merge(opts: (ctx[:opts] || {}).merge(opts.reject { |k, _| k == 'constraints' })), file)
  when :resources, :resource
    sing = name == :resource
    pos.select { |p| p.is_a?(String) || p.is_a?(Symbol) }.each do |rname|
      rname = rname.to_s
      seg = opts['path'].is_a?(String) ? opts['path'] : rname
      ctrl = opts['controller'] ? opts['controller'].to_s : (sing ? plural(rname) : rname)
      mod = opts['module'] ? [*ctx[:mod], opts['module'].to_s] : ctx[:mod]
      base = join(ctx[:path], seg)
      param = opts['param'] ? ":#{opts['param']}" : ':id'
      full = ctrl_name(mod, ctrl)
      if sing
        acts = actions_for(opts['only'], opts['except'], %w[create show update destroy new edit])
        { 'create' => ['POST', base], 'show' => ['GET', base], 'update' => ['PATCH', base], 'destroy' => ['DELETE', base], 'new' => ['GET', join(base, 'new')], 'edit' => ['GET', join(base, 'edit')] }
          .each { |a, (v, p)| emit(v, p, full, a, file, line) if acts.include?(a) }
        res = { ctrl: full, member: base, collection: base, nested: base }
      else
        acts = actions_for(opts['only'], opts['except'], %w[index create new show update destroy edit])
        mem = join(base, param)
        { 'index' => ['GET', base], 'create' => ['POST', base], 'new' => ['GET', join(base, 'new')], 'show' => ['GET', mem], 'update' => ['PATCH', mem], 'destroy' => ['DELETE', mem], 'edit' => ['GET', join(mem, 'edit')] }
          .each { |a, (v, p)| emit(v, p, full, a, file, line) if acts.include?(a) }
        res = { ctrl: full, member: mem, collection: base, nested: join(base, ":#{singular(rname)}_id") }
      end
      walk(body(n), ctx.merge(path: res[:nested], mod: ctx[:mod], res: res, mode: nil, opts: nil), file)
    end
  when :member, :collection
    return unless ctx[:res]
    p = name == :member ? ctx[:res][:member] : ctx[:res][:collection]
    walk(body(n), ctx.merge(path: p, mode: name), file)
  when :get, :post, :put, :patch, :delete, :match, :root
    verbs = if name == :match then Array(opts['via'] == :dynamic ? 'get' : (opts['via'] || 'get')).map(&:to_s)
            elsif name == :root then ['get']
            else [name.to_s] end
    verbs = %w[get post put patch delete] if verbs.include?('all')
    target = pos[0]
    to = opts['to'] || (name == :root ? pos[0] : nil)
    to = nil if to == :dynamic
    # `get 'path' => 'ctrl#action'` style
    if to.nil? && (h = n.arguments&.arguments&.find { |a| a.is_a?(Prism::KeywordHashNode) })
      h.elements.each { |el| to = val(el.value) if el.respond_to?(:key) && val(el.key).is_a?(String) && val(el.key).start_with?('/') && (target = val(el.key)) && val(el.value).is_a?(String) }
    end
    on = opts['on']
    base = ctx[:path]
    if ctx[:res] && on.to_s == 'member' then base = ctx[:res][:member]
    elsif ctx[:res] && on.to_s == 'collection' then base = ctx[:res][:collection]
    end
    path = name == :root ? join(ctx[:path]) : join(base, target.is_a?(String) || target.is_a?(Symbol) ? (opts['path'] || target).to_s : nil)
    ctrl = act = nil
    if to.is_a?(String) && to.include?('#')
      c, act = to.split('#', 2)
      ctrl = ctrl_name(ctx[:mod], c)
    elsif to.is_a?(String)
      $skipped['redirect/rack app'] += 1
      return
    else
      act = opts['action'] ? opts['action'].to_s : target.to_s.sub(%r{^/}, '').split('/').last.to_s.tr('-', '_')
      ctrl = if opts['controller'] then ctrl_name(ctx[:mod], opts['controller'])
             elsif ctx[:res] then ctx[:res][:ctrl]
             end
    end
    if ctrl.nil? || act.nil? || act.empty?
      $skipped["#{name} without controller"] += 1
      return
    end
    verbs.each { |v| emit(v, path, ctrl, act, file, line) }
  when :devise_for, :use_doorkeeper, :mount, :concerns, :direct, :resolve, :use_doorkeeper_openid_connect
    $skipped[name.to_s] += 1
  else
    $skipped["other:#{name}"] += 1 if n.block
    walk(body(n), ctx, file) if n.block
  end
end

main = File.join(ROOT, 'config/routes.rb')
abort '[]' unless File.exist?(main)
prog = Prism.parse_file(main).value
# Rails.application.routes.draw do ... end
draws = []
finder = lambda do |node|
  return unless node.is_a?(Prism::Node)
  draws << node if node.is_a?(Prism::CallNode) && node.name == :draw && node.block && node.receiver
  node.compact_child_nodes.each { |c| finder.call(c) }
end
finder.call(prog)
draws.each { |d| walk(body(d), { path: '', mod: [], res: nil, opts: nil }, 'config/routes.rb') }
puts JSON.generate({ routes: $out, skipped: $skipped })
