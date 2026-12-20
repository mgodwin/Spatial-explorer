# frozen_string_literal: true
#
# Spatial Software Explorer — Ruby indexer.
#
# Compiles Ruby source (via Prism) into a language-independent behavioral IR:
#   INPUT TRANSFORM DECIDE CALL READ WRITE EMIT SPAWN AWAIT RETURN THROW REGION UNKNOWN
# plus framework "dialects" (ActiveRecord persistence + lifecycle, ActiveJob/Sidekiq
# concurrency, ActionMailer, HTTP controllers, external requests).
#
# Usage: ruby indexer/index.rb REPO_ROOT [REV] > index.json
#   With REV, files are read from git (git cat-file) so any revision can be indexed
#   without touching the working tree.

gem "prism"
require "prism"
require "json"
require "open3"
require "digest"

module Spatial
  IR_VERSION = 3

  # ---------------------------------------------------------------- source access
  class Source
    attr_reader :root, :rev

    def initialize(root, rev = nil)
      @root = File.expand_path(root)
      @rev = rev
    end

    def ruby_files
      paths = if @rev
        out, st = Open3.capture2("git", "-C", @root, "ls-tree", "-r", "--name-only", @rev)
        raise "git ls-tree failed for #{@rev}" unless st.success?
        out.split("\n")
      else
        out, st = Open3.capture2("git", "-C", @root, "ls-files", "--cached", "--others", "--exclude-standard")
        st.success? ? out.split("\n") : Dir.chdir(@root) { Dir.glob("**/*.rb") }
      end
      paths.select { |p| p.end_with?(".rb") }
    end

    def read_all(paths)
      unless @rev
        return paths.to_h { |p| [p, (File.read(File.join(@root, p), encoding: "UTF-8") rescue "")] }
      end
      res = {}
      Open3.popen2("git", "-C", @root, "cat-file", "--batch") do |i, o, _t|
        paths.each do |p|
          i.puts("#{@rev}:#{p}")
          i.flush
          header = o.gets
          next if header.nil? || header.include?("missing")
          size = header.split(" ")[2].to_i
          res[p] = o.read(size).force_encoding("UTF-8")
          o.read(1)
        end
        i.close
      end
      res
    end
  end

  # ------------------------------------------------------------- dialect tables
  module ActiveRecordDialect
    # name => [kind, semantics]
    PERSIST = {
      "save" => { lifecycle: %w[validation save], validations: true, callbacks: true, transaction: true, raises: false },
      "save!" => { lifecycle: %w[validation save], validations: true, callbacks: true, transaction: true, raises: true },
      "update" => { lifecycle: %w[validation save update], validations: true, callbacks: true, transaction: true, raises: false, attrs: true },
      "update!" => { lifecycle: %w[validation save update], validations: true, callbacks: true, transaction: true, raises: true, attrs: true },
      "update_attribute" => { lifecycle: %w[save update], validations: false, callbacks: true, transaction: true, raises: false, attrs: :positional },
      "update_attributes" => { lifecycle: %w[validation save update], validations: true, callbacks: true, transaction: true, attrs: true },
      "update_attributes!" => { lifecycle: %w[validation save update], validations: true, callbacks: true, transaction: true, raises: true, attrs: true },
      "create" => { lifecycle: %w[validation save create], validations: true, callbacks: true, transaction: true, attrs: true, constructs: true },
      "create!" => { lifecycle: %w[validation save create], validations: true, callbacks: true, transaction: true, raises: true, attrs: true, constructs: true },
      "find_or_create_by" => { lifecycle: %w[validation save create], validations: true, callbacks: true, transaction: true, attrs: true, constructs: true },
      "find_or_create_by!" => { lifecycle: %w[validation save create], validations: true, callbacks: true, transaction: true, raises: true, attrs: true, constructs: true },
      "create_or_find_by" => { lifecycle: %w[validation save create], validations: true, callbacks: true, transaction: true, attrs: true, constructs: true },
      "destroy" => { lifecycle: %w[destroy], validations: false, callbacks: true, transaction: true },
      "destroy!" => { lifecycle: %w[destroy], validations: false, callbacks: true, transaction: true, raises: true },
      "destroy_all" => { lifecycle: %w[destroy], validations: false, callbacks: true, transaction: true, bulk: true },
      "touch" => { lifecycle: %w[touch], validations: false, callbacks: true, transaction: true },
      "increment!" => { lifecycle: %w[save update], validations: false, callbacks: true, transaction: true, attrs: :positional },
      "toggle!" => { lifecycle: %w[save update], validations: false, callbacks: true, transaction: true, attrs: :positional },
      # bulk / callback-skipping operations
      "update_all" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true, attrs: true },
      "update_column" => { lifecycle: [], validations: false, callbacks: false, transaction: false, attrs: :positional },
      "update_columns" => { lifecycle: [], validations: false, callbacks: false, transaction: false, attrs: true },
      "delete" => { lifecycle: [], validations: false, callbacks: false, transaction: false },
      "delete_all" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
      "insert_all" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
      "insert_all!" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true, raises: true },
      "upsert_all" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
      "upsert" => { lifecycle: [], validations: false, callbacks: false, transaction: false },
      "insert" => { lifecycle: [], validations: false, callbacks: false, transaction: false },
      "increment_counter" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
      "decrement_counter" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
      "update_counters" => { lifecycle: [], validations: false, callbacks: false, transaction: false, bulk: true },
    }.freeze

    QUERY_ONE = %w[find find_by find_by! first first! last last! take take! sole find_sole_by find_or_initialize_by new build].freeze
    QUERY_MANY = %w[where all order limit includes preload eager_load joins left_joins not or select distinct offset reorder rewhere unscope lock find_each find_in_batches in_batches].freeze
    QUERY_SCALAR = %w[count sum average minimum maximum exists? any? none? pluck pick ids calculate].freeze

    CALLBACK_MACROS = %w[
      before_validation after_validation before_save around_save after_save before_create around_create after_create
      before_update around_update after_update before_destroy around_destroy after_destroy after_commit after_rollback
      after_create_commit after_update_commit after_destroy_commit after_save_commit after_initialize after_find after_touch
    ].freeze

    ASSOC_MACROS = %w[belongs_to has_many has_one has_and_belongs_to_many].freeze
    VALIDATION_MACROS = %w[validates validate validates_presence_of validates_uniqueness_of validates_format_of validates_length_of validates_numericality_of validates_inclusion_of validates_associated validates_with].freeze

    # Which callbacks a persistence op triggers, given the record lifecycle stages.
    def self.callback_events(stages)
      ev = []
      return ev if stages.empty?
      ev += %w[before_validation after_validation] if stages.include?("validation")
      if stages.include?("save")
        ev += %w[before_save around_save after_save after_save_commit after_commit after_rollback]
      end
      ev += %w[before_create around_create after_create after_create_commit] if stages.include?("create")
      ev += %w[before_update around_update after_update after_update_commit] if stages.include?("update")
      ev += %w[before_destroy around_destroy after_destroy after_destroy_commit after_commit after_rollback] if stages.include?("destroy")
      ev += %w[after_touch] if stages.include?("touch")
      ev.uniq
    end
  end

  # persistence verbs distinctive enough to classify on an untyped receiver
  UNTYPED_PERSIST = %w[save! update! update_columns update_column update_all destroy! destroy_all delete_all insert_all insert_all! upsert_all create! increment! toggle! find_or_create_by! update_attribute].freeze
  EXTERNAL_CONSTS = %w[Net::HTTP Faraday HTTP HTTParty RestClient Excon Typhoeus Aws Stripe Twilio Redis OpenSSL Resolv Socket TCPSocket URI Down].freeze
  EMIT_METHODS = %w[instrument broadcast broadcast_to publish emit notify trigger broadcast_replace_to broadcast_append_to broadcast_prepend_to broadcast_remove_to broadcast_update_to].freeze
  SPAWN_METHODS = %w[perform_later perform_async perform_in perform_at perform_bulk push_bulk deliver_later set enqueue].freeze
  BENIGN = %w[
    puts p pp print require require_relative attr_reader attr_writer attr_accessor private protected public module_function
    include extend prepend lambda proc loop freeze dup tap then yield_self block_given? respond_to? is_a? kind_of? nil? present?
    blank? presence to_s to_i to_f to_a to_h to_sym inspect class send public_send instance_variable_get format sprintf
    raise fail new super binding sleep rand Integer Float String Array Hash catch throw __method__ alias_method
    define_method delegate private_constant
  ].freeze

  # ------------------------------------------------------------------ the index
  class Index
    attr_reader :entities, :methods, :tables, :files, :tests

    def initialize(source)
      @source = source
      @entities = {}     # fqn => entity hash
      @methods = {}      # id  => method hash
      @tables = {}       # table => [columns]
      @files = {}        # path => {lines:, digest:}
      @tests = []        # test file paths
      @texts = {}
      @asts = {}
    end

    def build
      all = @source.ruby_files
      skip = %r{(\A|/)(vendor|node_modules|tmp|log|coverage|\.bundle|db/migrate)/}
      src = all.reject { |p| p =~ skip }
      tests, code = src.partition { |p| p =~ %r{(\A|/)(spec|test)/} || p.end_with?("_spec.rb", "_test.rb") }
      @tests = tests
      texts = @source.read_all(code + (all.include?("db/schema.rb") ? ["db/schema.rb"] : []))
      parse_schema(texts.delete("db/schema.rb")) if texts.key?("db/schema.rb")
      texts.each do |path, text|
        next if text.nil? || text.bytesize > 600_000
        res = Prism.parse(text, filepath: path)
        @texts[path] = text
        @asts[path] = res.value
        @files[path] = { lines: text.count("\n") + 1, digest: Digest::SHA1.hexdigest(text)[0, 12] }
        Skeleton.new(self, path, text).visit(res.value)
      end
      finalize_entities
      @asts.each { |path, ast| Compiler.new(self, path, @texts[path]).run(ast) }
      self
    end

    def text(path) = @texts[path]

    # --- schema.rb: create_table "orders" do |t| t.string "status" ...
    def parse_schema(text)
      return unless text
      cur = nil
      text.each_line do |l|
        if (m = l.match(/create_table\s+"([^"]+)"/))
          cur = m[1]
          @tables[cur] = ["id"]
        elsif cur && (m = l.match(/\A\s*t\.(\w+)\s+"([^"]+)"/))
          @tables[cur] << m[2] unless m[1] == "index"
        elsif cur && l =~ /\A\s*end\b/
          cur = nil
        end
      end
    end

    def add_entity(fqn, attrs)
      e = (@entities[fqn] ||= {
        id: fqn, name: fqn.split("::").last, kind: attrs[:kind], files: [], locs: [], superclass: nil,
        includes: [], members: [], rails: { associations: [], callbacks: [], validations: [], scopes: [] },
        consts: [],
      })
      e[:files] << attrs[:file] unless e[:files].include?(attrs[:file])
      e[:locs] << [attrs[:file], attrs[:line], attrs[:end_line]]
      e[:superclass] ||= attrs[:superclass]
      e
    end

    def add_method(m)
      @methods[m[:id]] = m
      @entities[m[:owner]][:members] << m[:id] unless @entities[m[:owner]][:members].include?(m[:id])
    end

    # Resolve a constant name as written, relative to a lexical nesting.
    def resolve_const(name, nesting)
      return nil unless name
      if name.start_with?("::")
        name = name.delete_prefix("::")
        return @entities.key?(name) ? name : nil
      end
      nesting.length.downto(0) do |i|
        cand = (nesting[0, i] + [name]).join("::")
        return cand if @entities.key?(cand)
      end
      nil
    end

    def finalize_entities
      @entities.each_value do |e|
        e[:superclass_id] = resolve_const(e[:superclass], e[:id].split("::")[0..-2]) if e[:superclass]
        # `include Closeable` inside `class Card` is looked up from inside Card's body first (Card::Closeable)
        e[:include_ids] = e[:includes].map { |n| resolve_const(n, e[:id].split("::")) }.compact - [e[:id]]
      end
      @entities.each_value do |e|
        e[:ar] = ancestors(e[:id]).any? { |a| a == "ApplicationRecord" } ||
                 %w[ApplicationRecord ActiveRecord::Base].include?(e[:superclass])
        e[:ar] ||= ancestors(e[:id]).any? { |a| %w[ApplicationRecord ActiveRecord::Base].include?(@entities[a]&.dig(:superclass)) }
        e[:table] = e[:ar] ? tableize(e[:name]) : nil
        e[:table] = nil if e[:table] && !@tables.empty? && !@tables.key?(e[:table]) && !(e[:table] = sti_table(e))
        e[:lane] = classify_lane(e)
        e[:role] = e[:lane]
      end
    end

    def sti_table(e)
      ancestors(e[:id]).each { |a| t = tableize(@entities[a][:name]); return t if @tables.key?(t) }
      nil
    end

    def tableize(name)
      s = name.gsub(/([A-Z]+)([A-Z][a-z])/, '\1_\2').gsub(/([a-z\d])([A-Z])/, '\1_\2').downcase
      return s if s.end_with?("s") && !s.end_with?("ss", "us")
      return s.sub(/y\z/, "ies") if s =~ /[^aeiou]y\z/
      return s + "es" if s =~ /(s|x|z|ch|sh)\z/
      s + "s"
    end

    def ancestors(fqn, seen = {})
      return [] if seen[fqn] || !@entities[fqn]
      seen[fqn] = true
      e = @entities[fqn]
      list = []
      (e[:include_ids] || []).each { |i| list << i; list.concat(ancestors(i, seen)) }
      if (s = e[:superclass_id])
        list << s
        list.concat(ancestors(s, seen))
      end
      list
    end

    def classify_lane(e)
      f = e[:files].first.to_s
      sup = [e[:superclass], *ancestors(e[:id]).map { |a| @entities[a][:superclass] }].compact
      incs = e[:includes] + ancestors(e[:id]).flat_map { |a| @entities[a][:includes] }
      return "http" if f.include?("app/controllers/") || sup.any? { |s| s =~ /Controller\z/ }
      return "job" if f =~ %r{app/(jobs|workers|sidekiq)/} || sup.any? { |s| s =~ /(ApplicationJob|ActiveJob::Base)\z/ } ||
                      incs.any? { |i| i =~ /\ASidekiq::(Worker|Job)\z/ }
      return "mail" if f.include?("app/mailers/") || sup.any? { |s| s =~ /Mailer\z/ }
      return "model" if e[:ar] || f.include?("app/models/")
      return "service" if f =~ %r{app/(services|interactors|operations|commands)/}
      return "view" if f =~ %r{app/(helpers|views|presenters|serializers|components)/}
      return "config" if f.start_with?("config/")
      seg = f.split("/")
      seg.first == "lib" ? "lib" : (seg.first || "other")
    end

    def to_h
      {
        ir_version: IR_VERSION, root: @source.root, rev: @source.rev,
        entities: @entities.values, methods: @methods.values, tables: @tables, files: @files, tests: @tests,
      }
    end
  end

  def self.const_name(node)
    case node
    when Prism::ConstantReadNode then node.name.to_s
    when Prism::ConstantPathNode
      parent = node.parent ? const_name(node.parent) : ""
      parent ? "#{parent}::#{node.name}" : nil
    end
  end

  def self.loc(node)
    l = node.location
    [l.start_line, l.start_column, l.end_line, l.end_column]
  end

  # ------------------------------------------------------ pass 1: the skeleton
  # Classes, modules, method signatures, Rails macros (associations, callbacks...).
  class Skeleton
    def initialize(index, path, text)
      @index = index
      @path = path
      @text = text
      @nesting = []
      @visibility = [:public]
      @singleton_ctx = [false]
    end

    def visit(node)
      return unless node.is_a?(Prism::Node)
      case node
      when Prism::ClassNode, Prism::ModuleNode
        name = Spatial.const_name(node.constant_path) || "?"
        fqn = (@nesting + [name]).join("::")
        sup = node.is_a?(Prism::ClassNode) && node.superclass ? Spatial.const_name(node.superclass) : nil
        @index.add_entity(fqn, kind: node.is_a?(Prism::ClassNode) ? "class" : "module", file: @path,
                               line: node.location.start_line, end_line: node.location.end_line, superclass: sup)
        @nesting.push(*name.split("::"))
        @visibility.push(:public)
        node.body&.compact_child_nodes&.each { |c| visit(c) }
        @visibility.pop
        name.split("::").size.times { @nesting.pop }
      when Prism::SingletonClassNode
        @singleton_ctx.push(true)
        node.body&.compact_child_nodes&.each { |c| visit(c) }
        @singleton_ctx.pop
      when Prism::DefNode
        add_def(node)
      when Prism::CallNode
        macro(node)
        if %i[included class_methods concerning with_options].include?(node.name)
          # `with_options class_name: 'Mute' do has_many ... end` applies its options inside
          (@with_opts ||= []).push((@with_opts.last || {}).merge(node.name == :with_options ? kwargs(node) : {}))
          @singleton_ctx.push(node.name == :class_methods) # concern `class_methods do` defines class methods
          node.block&.body&.compact_child_nodes&.each { |c| visit(c) }
          @singleton_ctx.pop
          @with_opts.pop
        end
      when Prism::StatementsNode
        node.body.each { |c| visit(c) }
      else
        node.compact_child_nodes.each { |c| visit(c) } if node.is_a?(Prism::BeginNode) || node.is_a?(Prism::ProgramNode) || node.is_a?(Prism::IfNode)
      end
    end

    def owner
      return nil if @nesting.empty?
      @nesting.join("::")
    end

    def add_def(node)
      own = owner || begin
        @index.add_entity("(main)", kind: "module", file: @path, line: 1, end_line: 1, superclass: nil)
        "(main)"
      end
      singleton = node.receiver.is_a?(Prism::SelfNode) || @singleton_ctx.last
      id = "#{own}#{singleton ? '.' : '#'}#{node.name}"
      params = []
      if (ps = node.parameters)
        ps.requireds.each { |p| params << { name: p.respond_to?(:name) ? p.name.to_s : "(destructure)", kind: "req" } }
        ps.optionals.each { |p| params << { name: p.name.to_s, kind: "opt" } }
        params << { name: ps.rest.name.to_s, kind: "rest" } if ps.rest.respond_to?(:name) && ps.rest.name
        ps.keywords.each { |p| params << { name: p.name.to_s, kind: p.is_a?(Prism::RequiredKeywordParameterNode) ? "key" : "keyopt" } }
        params << { name: ps.keyword_rest.name.to_s, kind: "keyrest" } if ps.keyword_rest.respond_to?(:name) && ps.keyword_rest.name
        params << { name: ps.block.name.to_s, kind: "block" } if ps.block&.name
      end
      @index.add_method(
        id: id, owner: own, name: node.name.to_s, singleton: singleton, visibility: @visibility.last.to_s,
        file: @path, loc: Spatial.loc(node), params: params, ops: [], returns: { fields: [], kinds: [] },
        field_uses: [], sig: nil, lines: node.location.end_line - node.location.start_line + 1
      )
    end

    def sym_args(node)
      (node.arguments&.arguments || []).filter_map { |a| a.is_a?(Prism::SymbolNode) ? a.unescaped : nil }
    end

    def kwargs(node)
      h = {}
      (node.arguments&.arguments || []).each do |a|
        next unless a.is_a?(Prism::KeywordHashNode) || a.is_a?(Prism::HashNode)
        a.elements.each do |el|
          next unless el.is_a?(Prism::AssocNode) && el.key.is_a?(Prism::SymbolNode)
          h[el.key.unescaped] = el.value.slice
        end
      end
      h
    end

    def macro(node)
      return if node.receiver && !node.receiver.is_a?(Prism::SelfNode)
      own = owner
      return unless own
      ent = @index.entities[own]
      n = node.name.to_s
      if %w[private protected public].include?(n) && node.arguments.nil?
        @visibility[-1] = n.to_sym
      elsif %w[include extend prepend].include?(n)
        (node.arguments&.arguments || []).each { |a| (c = Spatial.const_name(a)) && ent[:includes] << c }
      elsif ActiveRecordDialect::ASSOC_MACROS.include?(n)
        name = sym_args(node).first
        return unless name
        kw = ((@with_opts || []).last || {}).merge(kwargs(node))
        cls = kw["class_name"]&.delete('"\'') || camelize(%w[has_many has_and_belongs_to_many].include?(n) ? singularize(name) : name)
        ent[:rails][:associations] << { kind: n, name: name, class_name: cls, through: kw["through"]&.delete(":"),
                                        dependent: kw["dependent"]&.delete(":"), polymorphic: kw.key?("polymorphic"),
                                        line: node.location.start_line, file: @path }
      elsif ActiveRecordDialect::CALLBACK_MACROS.include?(n)
        kw = kwargs(node)
        targets = sym_args(node)
        block_loc = node.block ? Spatial.loc(node.block) : nil
        targets = ["(block)"] if targets.empty? && node.block
        targets.each do |t|
          ent[:rails][:callbacks] << { event: n, method: t, on: kw["on"], if: kw["if"], unless: kw["unless"],
                                       line: node.location.start_line, file: @path, block_loc: block_loc }
        end
      elsif ActiveRecordDialect::VALIDATION_MACROS.include?(n)
        ent[:rails][:validations] << { kind: n, args: (node.arguments&.slice || "")[0, 120], line: node.location.start_line, file: @path,
                                       methods: n == "validate" ? sym_args(node) : [] }
      elsif n == "scope"
        name = sym_args(node).first
        ent[:rails][:scopes] << { name: name, line: node.location.start_line, file: @path, src: node.slice[0, 200] } if name
      elsif %w[attr_reader attr_accessor attr_writer].include?(n)
        (ent[:attrs] ||= []).concat(sym_args(node))
      elsif n == "delegate"
        to = kwargs(node)["to"]&.delete(":")
        sym_args(node).each { |m| (ent[:delegates] ||= {})[m] = to } if to
      elsif %w[sidekiq_options queue_as].include?(n)
        ent[:rails][:queue] = (node.arguments&.slice || "")[0, 80]
      end
    end

    def camelize(s) = s.split("_").map(&:capitalize).join
    def singularize(s)
      return s.sub(/ies\z/, "y") if s.end_with?("ies")
      return s.sub(/(ss|x|ch|sh)es\z/, '\1') if s =~ /(ss|x|ch|sh)es\z/
      s.end_with?("s") && !s.end_with?("ss") ? s[0..-2] : s
    end
  end

  # ------------------------------------------------- pass 2: behavioral IR ops
  #
  # A type is a hash: { c: "Order", coll: true/false, conf: "exact"|"convention"|"name", cls: true (class object) }
  class Compiler
    def initialize(index, path, text)
      @index = index
      @path = path
      @text = text
      @nesting = []
      @singleton_ctx = [false]
    end

    def run(node)
      walk_decl(node)
    end

    def walk_decl(node)
      return unless node.is_a?(Prism::Node)
      case node
      when Prism::ClassNode, Prism::ModuleNode
        name = Spatial.const_name(node.constant_path) || "?"
        @nesting.push(*name.split("::"))
        @ivar_types = scan_ivars(node)
        node.body&.compact_child_nodes&.each { |c| walk_decl(c) }
        name.split("::").size.times { @nesting.pop }
      when Prism::SingletonClassNode
        @singleton_ctx.push(true)
        node.body&.compact_child_nodes&.each { |c| walk_decl(c) }
        @singleton_ctx.pop
      when Prism::DefNode
        own = @nesting.empty? ? "(main)" : @nesting.join("::")
        singleton = node.receiver.is_a?(Prism::SelfNode) || @singleton_ctx.last
        id = "#{own}#{singleton ? '.' : '#'}#{node.name}"
        m = @index.methods[id]
        MethodCompiler.new(@index, m, self, singleton).compile(node) if m && m[:loc][0] == node.location.start_line
      when Prism::CallNode
        if node.block && %i[included class_methods concerning with_options].include?(node.name)
          @singleton_ctx.push(node.name == :class_methods)
          node.block.body&.compact_child_nodes&.each { |c| walk_decl(c) }
          @singleton_ctx.pop
        end
      else
        node.compact_child_nodes.each { |c| walk_decl(c) } if node.is_a?(Prism::StatementsNode) || node.is_a?(Prism::ProgramNode) || node.is_a?(Prism::BeginNode)
      end
    end

    attr_reader :nesting, :ivar_types

    # ivar types across the class body: @order = Order.find(...) anywhere => @order : Order
    def scan_ivars(node)
      types = {}
      # constructor injection: `def initialize(gateway: PaymentGateway.new)` + `@gateway = gateway`
      defaults = {}
      stack = [node]
      while (n = stack.pop)
        if n.is_a?(Prism::OptionalKeywordParameterNode) || n.is_a?(Prism::OptionalParameterNode)
          t = static_type(n.value)
          defaults[n.name.to_s] = t.merge(conf: "default") if t
        end
        stack.concat(n.compact_child_nodes)
      end
      stack = [node]
      while (n = stack.pop)
        if n.is_a?(Prism::InstanceVariableWriteNode) || n.is_a?(Prism::InstanceVariableOrWriteNode)
          t = static_type(n.value)
          t ||= defaults[n.value.name.to_s] if n.value.is_a?(Prism::LocalVariableReadNode)
          types[n.name.to_s] ||= t if t
        end
        stack.concat(n.compact_child_nodes)
      end
      types
    end

    def static_type(v)
      return nil unless v.is_a?(Prism::CallNode)
      r = v.receiver
      while r.is_a?(Prism::CallNode) && ActiveRecordDialect::QUERY_MANY.include?(r.name.to_s)
        r = r.receiver
      end
      c = Spatial.const_name(r)
      return nil unless c
      fq = @index.resolve_const(c, @nesting)
      return nil unless fq
      n = v.name.to_s
      return { c: fq, conf: "exact" } if n == "new" || ActiveRecordDialect::QUERY_ONE.include?(n) || %w[create create! find_or_create_by find_or_create_by!].include?(n)
      return { c: fq, coll: true, conf: "exact" } if ActiveRecordDialect::QUERY_MANY.include?(n)
      nil
    end
  end

  class MethodCompiler
    def initialize(index, meth, cls_compiler, singleton)
      @index = index
      @m = meth
      @cc = cls_compiler
      @singleton = singleton
      @owner = meth[:owner]
      @ops = meth[:ops]
      @guards = []       # stack of [decide_op_index, branch]
      @regions = []      # stack of {kind:, label:, op:}
      @vars = {}         # local var => type
      @var_def = {}      # local var => op index that last defined it
    end

    def owner_ent = @index.entities[@owner]

    def compile(node)
      @m[:params].each_with_index do |p, i|
        t = type_from_name(p[:name])
        @vars[p[:name]] = t if t
        op = add(k: "INPUT", label: p[:name], loc: param_loc(node, p[:name]), defs: [p[:name]], param: i,
                 type: t && t[:c], type_conf: t && t[:conf])
        @var_def[p[:name]] = op
      end
      body = node.body
      stmts = body.is_a?(Prism::StatementsNode) ? body.body : (body ? [body] : [])
      if body.is_a?(Prism::BeginNode)
        walk_begin(body, tail: true)
      else
        walk_stmts(stmts, tail: true)
      end
      @m[:sig] = Digest::SHA1.hexdigest(@ops.map { |o| op_sig(o) }.join("|"))[0, 12]
      @m[:effects] = summarize
    end

    def param_loc(node, name)
      ps = node.parameters
      return Spatial.loc(node)[0, 2] * 2 unless ps
      ps.compact_child_nodes.flatten.each do |p|
        next unless p.is_a?(Prism::Node)
        return Spatial.loc(p) if p.respond_to?(:name) && p.name.to_s == name
      end
      Spatial.loc(ps)
    end

    def op_sig(o)
      [o[:k], o[:label], o[:target], o[:field], (o[:guard] || []).map { |g| "#{@ops[g[0]][:label]}:#{g[1]}" }.join(","),
       (o[:ctx] || []).join(","), (o[:args] || []).join(","), (o[:kv] || {}).to_a.join(","), (o[:attrs] || []).join(","), o[:persist]].join("~")
    end

    def add(h)
      h[:i] = @ops.size
      h[:guard] = @guards.map(&:dup) unless @guards.empty?
      h[:ctx] = @regions.map { |r| "#{r[:kind]}:#{r[:op]}" } unless @regions.empty?
      h[:loc] ||= nil
      @ops << h
      h[:i]
    end

    # ---------------------------------------------------------------- walking
    def walk_stmts(stmts, tail: false)
      stmts.each_with_index { |s, i| walk(s, tail: tail && i == stmts.size - 1) }
    end

    def walk_body(n, tail: false)
      return unless n
      if n.is_a?(Prism::StatementsNode)
        walk_stmts(n.body, tail: tail)
      elsif n.is_a?(Prism::BeginNode)
        walk_begin(n, tail: tail)
      else
        walk(n, tail: tail)
      end
    end

    def walk_begin(n, tail: false)
      if n.rescue_clause || n.ensure_clause
        op = add(k: "REGION", label: "rescue boundary", region: "rescue", loc: Spatial.loc(n),
                 rescues: rescue_classes(n.rescue_clause))
        @regions.push(kind: "rescue", op: op)
        walk_body(n.statements, tail: tail && !n.ensure_clause)
        @regions.pop
        rc = n.rescue_clause
        while rc
          @guards.push([op, "rescue #{rescue_classes(rc).first(3).join(', ').then { |s| s.empty? ? 'StandardError' : s }}"])
          walk_body(rc.statements, tail: tail)
          @guards.pop
          rc = rc.respond_to?(:subsequent) ? rc.subsequent : rc.consequent
        end
        walk_body(n.else_clause&.statements, tail: tail)
        walk_body(n.ensure_clause&.statements)
      else
        walk_body(n.statements, tail: tail)
      end
    end

    def rescue_classes(rc)
      return [] unless rc
      list = rc.exceptions.map { |e| Spatial.const_name(e) || e.slice }
      list.empty? ? ["StandardError"] : list
    end

    def text(n, max = 120)
      s = n.slice.gsub(/\s+/, " ")
      s.length > max ? s[0, max - 1] + "…" : s
    end

    def walk(n, tail: false)
      return nil unless n.is_a?(Prism::Node)
      case n
      when Prism::IfNode, Prism::UnlessNode
        walk_cond(n, tail)
      when Prism::CaseNode, Prism::CaseMatchNode
        walk(n.predicate) if n.predicate
        d = add(k: "DECIDE", label: "case #{n.predicate ? text(n.predicate, 60) : ''}".strip, loc: Spatial.loc(n), uses: uses_of(n.predicate),
                cond: n.predicate ? text(n.predicate) : nil)
        n.conditions.each do |w|
          @guards.push([d, "when #{text(w.respond_to?(:conditions) ? w.conditions.first : w.pattern, 40)}"]) rescue @guards.push([d, "when"])
          walk_body(w.statements, tail: tail)
          @guards.pop
        end
        if n.else_clause
          @guards.push([d, "else"])
          walk_body(n.else_clause.statements, tail: tail)
          @guards.pop
        end
        d
      when Prism::WhileNode, Prism::UntilNode
        walk(n.predicate)
        d = add(k: "DECIDE", label: "#{n.is_a?(Prism::WhileNode) ? 'while' : 'until'} #{text(n.predicate, 60)}", loc: Spatial.loc(n),
                uses: uses_of(n.predicate), loop: true, cond: text(n.predicate))
        @guards.push([d, "loop"])
        walk_body(n.statements)
        @guards.pop
        d
      when Prism::AndNode, Prism::OrNode
        # short-circuit: right side is guarded by the left
        walk(n.left)
        d = add(k: "DECIDE", label: "#{n.is_a?(Prism::AndNode) ? 'if' : 'unless'} #{text(n.left, 60)}", loc: Spatial.loc(n.left),
                uses: uses_of(n.left), short: true, cond: text(n.left))
        @guards.push([d, "then"])
        r = walk(n.right, tail: tail)
        @guards.pop
        r
      when Prism::ReturnNode
        val = n.arguments&.arguments&.first
        walk(val) if val
        add_return(val, n)
      when Prism::LocalVariableWriteNode, Prism::LocalVariableOrWriteNode, Prism::LocalVariableOperatorWriteNode
        assign_local(n.name.to_s, n.value, n, tail)
      when Prism::MultiWriteNode
        walk(n.value)
        names = n.lefts.filter_map { |l| l.respond_to?(:name) ? l.name.to_s : nil }
        op = add(k: "TRANSFORM", label: "#{names.join(', ')} = …", loc: Spatial.loc(n), defs: names, uses: uses_of(n.value), expr: text(n))
        names.each { |nm| @var_def[nm] = op }
        op
      when Prism::InstanceVariableWriteNode, Prism::InstanceVariableOrWriteNode, Prism::InstanceVariableOperatorWriteNode
        walk(n.value)
        add(k: "WRITE", label: "#{n.name} =", state: "ivar", field: n.name.to_s, loc: Spatial.loc(n), uses: uses_of(n.value), expr: text(n))
      when Prism::InstanceVariableReadNode
        nil
      when Prism::CallNode
        walk_call(n, tail)
      when Prism::BeginNode
        walk_begin(n, tail: tail)
      when Prism::ParenthesesNode
        walk_body(n.body, tail: tail)
      when Prism::StatementsNode
        walk_stmts(n.body, tail: tail)
      when Prism::RescueModifierNode
        op = add(k: "REGION", label: "rescue modifier", region: "rescue", loc: Spatial.loc(n), rescues: ["StandardError"])
        @regions.push(kind: "rescue", op: op)
        walk(n.expression, tail: tail)
        @regions.pop
        @guards.push([op, "rescue"])
        walk(n.rescue_expression, tail: tail)
        @guards.pop
      when Prism::YieldNode
        (n.arguments&.arguments || []).each { |a| walk(a) }
        op = add(k: "CALL", label: "yield", loc: Spatial.loc(n), yield: true, uses: uses_of(n.arguments), expr: text(n))
        add_return_op(op, n) if tail
        op
      when Prism::HashNode, Prism::KeywordHashNode, Prism::ArrayNode
        n.compact_child_nodes.each { |c| walk(c) }
        add_return(n, n) if tail
      when Prism::SuperNode, Prism::ForwardingSuperNode
        (n.respond_to?(:arguments) && n.arguments ? n.arguments.arguments : []).each { |a| walk(a) }
        op = add(k: "CALL", label: "super", loc: Spatial.loc(n), super: true, target: resolve_super, expr: text(n))
        add_return_op(op, n) if tail
        op
      else
        n.compact_child_nodes.each { |c| walk(c) }
        if tail && !n.is_a?(Prism::DefNode)
          add_return(n, n)
        end
        nil
      end
    end

    def resolve_super
      anc = @index.ancestors(@owner)
      sep = @singleton ? "." : "#"
      anc.each { |a| id = "#{a}#{sep}#{@m[:name]}"; return id if @index.methods.key?(id) }
      nil
    end

    def walk_cond(n, tail)
      walk(n.predicate)
      neg = n.is_a?(Prism::UnlessNode)
      kw = neg ? "unless" : "if"
      d = add(k: "DECIDE", label: "#{kw} #{text(n.predicate, 70)}", loc: Spatial.loc(n.predicate), uses: uses_of(n.predicate),
              cond: text(n.predicate), negated: neg)
      @guards.push([d, "then"])
      walk_body(n.statements, tail: tail)
      @guards.pop
      alt = neg ? n.else_clause : (n.respond_to?(:subsequent) ? n.subsequent : n.consequent)
      if alt
        @guards.push([d, "else"])
        if alt.is_a?(Prism::ElseNode)
          walk_body(alt.statements, tail: tail)
        else
          walk(alt, tail: tail)
        end
        @guards.pop
      end
      d
    end

    def assign_local(name, value, n, tail)
      before = @ops.size
      walk(value)
      t = infer(value)
      @vars[name] = t if t
      last = @ops[before..].reverse.find { |o| %w[CALL READ WRITE SPAWN].include?(o[:k]) && o[:loc] && value && o[:loc] == Spatial.loc(value) }
      if last
        (last[:defs] ||= []) << name
        @var_def[name] = last[:i]
        op = last[:i]
      else
        op = add(k: "TRANSFORM", label: "#{name} = #{text(value, 50)}", loc: Spatial.loc(n), defs: [name], uses: uses_of(value), expr: text(n))
        @var_def[name] = op
      end
      add_return(value, n) if tail
      op
    end

    def uses_of(node)
      return [] unless node.is_a?(Prism::Node)
      found = []
      stack = [node]
      while (x = stack.pop)
        found << x.name.to_s if x.is_a?(Prism::LocalVariableReadNode)
        found << "@#{x.name.to_s.delete('@')}" if x.is_a?(Prism::InstanceVariableReadNode)
        stack.concat(x.compact_child_nodes)
      end
      found.uniq
    end

    # Record a RETURN op and, if the value is a hash literal or Struct-like, its fields.
    def add_return(val, n)
      fields = []
      if val.is_a?(Prism::HashNode) || val.is_a?(Prism::KeywordHashNode)
        fields = val.elements.filter_map { |e| e.is_a?(Prism::AssocNode) && e.key.is_a?(Prism::SymbolNode) ? e.key.unescaped : nil }
      elsif val.is_a?(Prism::CallNode) && val.name == :new && val.arguments
        kh = val.arguments.arguments.find { |a| a.is_a?(Prism::KeywordHashNode) }
        fields = kh.elements.filter_map { |e| e.is_a?(Prism::AssocNode) && e.key.is_a?(Prism::SymbolNode) ? e.key.unescaped : nil } if kh
      elsif val.is_a?(Prism::LocalVariableReadNode) && @var_def[val.name.to_s]
        src = @ops[@var_def[val.name.to_s]]
        fields = src[:hash_fields] || []
      end
      label = val ? text(val, 60) : "nil"
      @m[:returns][:fields] |= fields
      kind = if val.nil? || val.is_a?(Prism::NilNode) then "nil"
             elsif val.is_a?(Prism::TrueNode) || val.is_a?(Prism::FalseNode) then "bool"
             elsif val.is_a?(Prism::HashNode) then "hash"
             elsif val.is_a?(Prism::SelfNode) then "self"
             else "value"
             end
      @m[:returns][:kinds] |= [kind]
      add(k: "RETURN", label: label, loc: Spatial.loc(n), uses: uses_of(val), fields: fields, explicit: n.is_a?(Prism::ReturnNode), rkind: kind)
    end

    def add_return_op(op_idx, n)
      @m[:returns][:kinds] |= ["value"]
      add(k: "RETURN", label: @ops[op_idx][:label], loc: Spatial.loc(n), uses: [], from: op_idx, rkind: "value", fields: @ops[op_idx][:rfields] || [])
    end

    # ---------------------------------------------------------------- types
    def model_ent(t) = t && @index.entities[t[:c]]

    RAILS_REQUEST_OBJECTS = %w[session cookies flash params request response headers].freeze

    def type_from_name(name)
      return nil if name.nil? || name.empty?
      base = name.sub(/_id\z/, "")
      return nil if base != name
      coll = false
      cand = camelize(name)
      if !@index.entities.key?(cand) && name.end_with?("s")
        cand = camelize(singularize(name))
        coll = true
      end
      fq = @index.resolve_const(cand, @cc.nesting)
      fq && @index.entities[fq][:kind] == "class" ? { c: fq, coll: coll, conf: "name" } : nil
    end

    def camelize(s) = s.split("_").map(&:capitalize).join
    def singularize(s)
      return s.sub(/ies\z/, "y") if s.end_with?("ies")
      s.end_with?("s") ? s[0..-2] : s
    end

    def infer(n)
      case n
      when Prism::LocalVariableReadNode then @vars[n.name.to_s]
      when Prism::InstanceVariableReadNode then @cc.ivar_types&.dig(n.name.to_s) || type_from_name(n.name.to_s.delete("@"))
      when Prism::SelfNode then { c: @owner, cls: @singleton, conf: "exact" }
      when Prism::ConstantReadNode, Prism::ConstantPathNode
        fq = @index.resolve_const(Spatial.const_name(n), @cc.nesting)
        fq ? { c: fq, cls: true, conf: "exact" } : nil
      when Prism::CallNode
        rt = n.receiver ? infer(n.receiver) : { c: @owner, cls: @singleton, conf: "exact" }
        name = n.name.to_s
        # Current.account, Current.user: ActiveSupport::CurrentAttributes holds the request's records
        if rt && rt[:cls] && @index.entities[rt[:c]]&.dig(:superclass).to_s =~ /CurrentAttributes\z/ && !find_method(rt[:c], name, true)
          return type_from_name(name)
        end
        if rt && rt[:cls]
          return { c: rt[:c], conf: rt[:conf] } if name == "new" || ActiveRecordDialect::QUERY_ONE.include?(name) || %w[create create! find_or_create_by find_or_create_by!].include?(name)
          return { c: rt[:c], coll: true, conf: rt[:conf] } if ActiveRecordDialect::QUERY_MANY.include?(name)
          if (sc = scope_of(rt[:c], name)) then return { c: rt[:c], coll: true, conf: "exact", scope: sc } end
        end
        if rt && rt[:coll]
          return { c: rt[:c], conf: rt[:conf] } if ActiveRecordDialect::QUERY_ONE.include?(name) || %w[first last sample].include?(name)
          return rt if ActiveRecordDialect::QUERY_MANY.include?(name) || scope_of(rt[:c], name)
        end
        if rt && !rt[:cls] && !rt[:coll]
          if (a = association(rt[:c], name))
            tc = @index.resolve_const(a[:class_name], rt[:c].split("::")[0..-2])
            return tc ? { c: tc, coll: %w[has_many has_and_belongs_to_many].include?(a[:kind]), conf: rt[:conf] } : nil
          end
        end
        if !n.receiver && name =~ /\Acurrent_(\w+)\z/
          return type_from_name(Regexp.last_match(1))
        end
        if !n.receiver && n.arguments.nil? && !find_method(@owner, name, @singleton)
          if %w[object record resource model subject].include?(name)
            base = @owner.split("::").last.sub(/(Serializer|Presenter|Policy|Decorator|Validator|Form|Controller)\z/, "")
            fq = @index.resolve_const(base, @cc.nesting) || @index.resolve_const(singularize(base), @cc.nesting)
            return { c: fq, conf: "convention" } if fq && @index.entities[fq][:kind] == "class"
          end
          # a bare `session` / `cookies` in a controller is Rails' per-request object, not a model of that name
          return nil if RAILS_REQUEST_OBJECTS.include?(name) && %r{app/(controllers|helpers)/}.match?(@m[:file].to_s)
          return type_from_name(name)
        end
        nil
      end
    end

    # the model a concern is mixed into, when one model includes it (Card::Closeable -> Card)
    def concern_host(mod)
      @concern_hosts ||= {}
      return @concern_hosts[mod] if @concern_hosts.key?(mod)
      e = @index.entities[mod]
      @concern_hosts[mod] = if e && e[:kind] == "module"
        hosts = @index.entities.values.select { |x| x[:kind] == "class" && (x[:include_ids] || []).include?(mod) }
        hosts.size == 1 ? hosts[0][:id] : nil
      end
    end

    def association(cls, name)
      ([cls] + @index.ancestors(cls)).each do |c|
        a = @index.entities[c][:rails][:associations].find { |x| x[:name] == name }
        return a.merge(owner: c) if a
      end
      nil
    end

    def scope_of(cls, name)
      ([cls] + @index.ancestors(cls)).each do |c|
        s = @index.entities[c][:rails][:scopes].find { |x| x[:name] == name }
        return s if s
      end
      nil
    end

    def find_method(cls, name, singleton)
      sep = singleton ? "." : "#"
      ([cls] + @index.ancestors(cls)).each do |c|
        id = "#{c}#{sep}#{name}"
        return id if @index.methods.key?(id)
      end
      nil
    end

    def column?(cls, name)
      e = @index.entities[cls]
      return false unless e && e[:table]
      cols = @index.tables[e[:table]] || []
      cols.include?(name.delete_suffix("?").delete_suffix("=")) || cols.include?(name.delete_suffix("_changed?").delete_suffix("_was"))
    end

    # ---------------------------------------------------------------- calls
    def walk_call(n, tail)
      name = n.name.to_s
      recv = n.receiver
      # transaction blocks open a REGION
      if name == "transaction" && n.block
        walk(recv) if recv
        op = add(k: "REGION", label: "transaction", region: "transaction", loc: Spatial.loc(n),
                 target_model: (infer(recv)&.dig(:c) if recv))
        @regions.push(kind: "transaction", op: op)
        walk_body(n.block.body, tail: tail)
        @regions.pop
        return op
      end
      if %w[with_lock lock! with_advisory_lock].include?(name) && n.block
        op = add(k: "REGION", label: name, region: "lock", loc: Spatial.loc(n))
        @regions.push(kind: "lock", op: op)
        walk_body(n.block.body, tail: tail)
        @regions.pop
        return op
      end

      # receiver and args are evaluated first
      walk(recv) if recv && !recv.is_a?(Prism::ConstantReadNode) && !recv.is_a?(Prism::ConstantPathNode)
      args = n.arguments&.arguments || []
      args.each { |a| walk(a) unless a.is_a?(Prism::BlockArgumentNode) }

      op = classify_call(n, name, recv, args)

      # blocks: iterate collections (DECIDE loop), or callbacks
      if n.block.is_a?(Prism::BlockNode)
        bparams = block_params(n.block)
        rt = recv ? infer(recv) : nil
        bparams.each { |bp| @vars[bp] = { c: rt[:c], conf: rt[:conf] } } if rt && rt[:coll] && bparams.size == 1
        iter = %w[each map flat_map select reject each_with_index find_each find_in_batches each_with_object filter_map sum count any? all? find detect group_by sort_by times each_slice in_batches].include?(name)
        if iter && op && op == @ops.size - 1 && @ops[op][:k] == "CALL" && @ops[op][:unknown]
          @ops.pop
          op = nil
        end
        if iter
          d = add(k: "DECIDE", label: "for each #{bparams.join(', ')} in #{recv ? text(recv, 40) : name}", loc: Spatial.loc(n), loop: true,
                  uses: uses_of(recv), cond: "#{name}")
          bparams.each { |bp| (@ops[d][:defs] ||= []) << bp; @var_def[bp] = d }
          @guards.push([d, "loop"])
          walk_body(n.block.body)
          @guards.pop
        else
          @guards.push([op, "block"]) if op
          walk_body(n.block.body)
          @guards.pop if op
        end
      end
      if tail && op
        add_return_op(op, n)
      elsif tail
        add_return(n, n) # value of an uninteresting expression (e.g. `domain.nil?`) is still a return
      end
      op
    end

    def block_params(b)
      ps = b.parameters
      return [] unless ps.is_a?(Prism::BlockParametersNode) && ps.parameters
      ps.parameters.requireds.filter_map { |p| p.respond_to?(:name) ? p.name.to_s : nil }
    end

    def kw_keys(args)
      args.flat_map do |a|
        next [] unless a.is_a?(Prism::KeywordHashNode) || a.is_a?(Prism::HashNode)
        a.elements.filter_map { |e| e.is_a?(Prism::AssocNode) && e.key.is_a?(Prism::SymbolNode) ? e.key.unescaped : nil }
      end
    end

    def kw_vals(args)
      args.each_with_object({}) do |a, h|
        next unless a.is_a?(Prism::KeywordHashNode) || a.is_a?(Prism::HashNode)
        a.elements.each { |e| h[e.key.unescaped] = text(e.value, 80) if e.is_a?(Prism::AssocNode) && e.key.is_a?(Prism::SymbolNode) }
      end
    end

    def classify_call(n, name, recv, args)
      loc = Spatial.loc(n)
      uses = (uses_of(recv) + args.flat_map { |a| uses_of(a) }).uniq
      expr = text(n, 160)
      base = { loc: loc, uses: uses, expr: expr, recv: recv ? text(recv, 50) : nil }
      base[:args] = args.map { |a| text(a, 80) } unless args.empty?

      # raise / fail
      if !recv && %w[raise fail].include?(name)
        exc = args.first ? (Spatial.const_name(args.first) || Spatial.const_name(args.first.receiver) rescue nil) : nil
        exc ||= args.first.is_a?(Prism::CallNode) ? Spatial.const_name(args.first.receiver) : nil
        return add(base.merge(k: "THROW", label: exc || "RuntimeError", exc: exc || "RuntimeError"))
      end
      # request params
      if !recv && name == "params"
        return add(base.merge(k: "INPUT", label: "params", source: "http"))
      end
      if recv.is_a?(Prism::CallNode) && recv.name == :params && !recv.receiver && name == "[]"
        return nil
      end
      if !recv && %w[render redirect_to head respond_with send_file send_data].include?(name)
        return add(base.merge(k: "RETURN", label: "#{name} #{args.first ? text(args.first, 40) : ''}".strip, http: true, rkind: "http",
                              fields: kw_keys(args)))
      end

      rt = recv ? infer(recv) : { c: @owner, cls: @singleton, conf: "exact", implicit: true }
      # inside a concern, `self` is the class that includes it: track_event / create_closure! live on the host
      if !recv && !@singleton && (host = concern_host(@owner)) && !find_method(@owner, name, false) && !association(@owner, name)
        rt = rt.merge(c: host, conf: "convention")
      end

      # field access on a local returned from a call: res[:total], res.total
      if recv.is_a?(Prism::LocalVariableReadNode)
        v = recv.name.to_s
        if name == "[]" && args.first.is_a?(Prism::SymbolNode)
          @m[:field_uses] << { var: v, field: args.first.unescaped, def_op: @var_def[v], loc: loc }
        elsif name == "fetch" && args.first.is_a?(Prism::SymbolNode)
          @m[:field_uses] << { var: v, field: args.first.unescaped, def_op: @var_def[v], loc: loc }
        elsif args.empty? && !rt
          @m[:field_uses] << { var: v, field: name, def_op: @var_def[v], loc: loc }
        end
      end

      # async: Job.perform_later / Worker.perform_async / Mailer.with(..).x.deliver_later
      if SPAWN_METHODS.include?(name) && name != "set"
        target, conf = spawn_target(recv, name)
        return add(base.merge(k: "SPAWN", label: "#{recv ? text(recv, 40) : ''}.#{name}", target: target, conf: conf,
                              payload: args.map { |a| text(a, 40) }, payload_uses: uses, async: name, exec: "job"))
      end
      if name == "deliver_now"
        target, conf = spawn_target(recv, name)
        return add(base.merge(k: "CALL", label: "#{text(recv, 40)}.deliver_now", target: target, conf: conf, mail: true))
      end

      # external interfaces
      cname = recv ? root_const(recv) : nil
      if cname && EXTERNAL_CONSTS.any? { |c| cname == c || cname.start_with?("#{c}::") } && !@index.resolve_const(cname, @cc.nesting)
        return add(base.merge(k: "CALL", label: "#{cname}.#{name}", external: cname, unknown: false))
      end
      # constant outside the repository (stdlib / gems / framework): opaque but known
      if cname && !@index.resolve_const(cname, @cc.nesting)
        return nil if %w[Time Date DateTime Integer Float String Array Hash Set Struct Comparable Kernel Math].include?(cname.split("::").first) && !%w[sleep].include?(name)
        return add(base.merge(k: "CALL", label: "#{text(recv, 40)}.#{name}", opaque: cname, name: name))
      end

      # events
      if EMIT_METHODS.include?(name) && (cname.to_s.include?("Notifications") || recv.nil? || name.start_with?("broadcast"))
        return add(base.merge(k: "EMIT", label: "#{name} #{args.first ? text(args.first, 40) : ''}".strip, event: args.first ? text(args.first, 60) : name))
      end

      if rt && rt[:c] && @index.entities[rt[:c]]
        return classify_typed(n, name, recv, args, rt, base)
      end

      # untyped receiver: still classify known AR-ish verbs by name, flagged uncertain
      if (sem = ActiveRecordDialect::PERSIST[name]) && recv && UNTYPED_PERSIST.include?(name)
        return add(base.merge(k: "WRITE", label: "#{text(recv, 30)}.#{name}", model: nil, persist: name, sem: sem,
                              attrs: kw_keys(args), conf: "untyped", unknown: true))
      end

      if !recv && BENIGN.include?(name)
        return nil if %w[private protected public include extend attr_reader attr_accessor require require_relative].include?(name)
        return nil if name == "new" || name =~ /\A(present\?|blank\?|nil\?|presence|to_\w+)\z/
      end
      return nil if recv && (name =~ /\A(to_\w+|present\?|blank\?|nil\?|presence|is_a\?|kind_of\?|respond_to\?|freeze|dup|inspect|==|!=|!|\+|-|\*|\/|<|>|<=|>=|<<|\[\]|\[\]=|&|\||===|=~|length|size|empty\?|any\?|strip|downcase|upcase|split|join|merge|merge!|keys|values|first|last|compact|uniq|flatten|include\?|key\?|map|each|select|reject|sum|max|min|sort|sort_by|reverse|tap|then|zero\?|positive\?|negative\?|round|abs|to_s|call)\z/) && !rt
      return nil if !recv && n.variable_call? && @vars.key?(name)

      # unknown (receiver of unknown type, or implicit framework call)
      unknown_label = recv ? "#{text(recv, 30)}.#{name}" : name
      add(base.merge(k: "CALL", label: unknown_label, unknown: true, name: name,
                     framework: !recv && @index.entities[@owner] && @index.entities[@owner][:lane] != "lib"))
    end

    def root_const(node)
      while node.is_a?(Prism::CallNode)
        node = node.receiver
      end
      Spatial.const_name(node)
    end

    def spawn_target(recv, name)
      node = recv
      # Mailer.with(...).receipt.deliver_later → Mailer#receipt
      if %w[deliver_later deliver_now].include?(name) && node.is_a?(Prism::CallNode)
        action = node.name.to_s
        r = node.receiver
        r = r.receiver while r.is_a?(Prism::CallNode) && %w[with].include?(r.name.to_s)
        c = Spatial.const_name(r)
        fq = c && @index.resolve_const(c, @cc.nesting)
        id = fq && (find_method(fq, action, false) || find_method(fq, action, true))
        return [id || (fq ? "#{fq}##{action}" : nil), id ? "exact" : "unresolved"]
      end
      node = node.receiver while node.is_a?(Prism::CallNode) && %w[set delay].include?(node.name.to_s)
      c = Spatial.const_name(node)
      fq = c && @index.resolve_const(c, @cc.nesting)
      if !fq && node.nil?
        fq = @owner
      end
      return [nil, "unresolved"] unless fq
      id = find_method(fq, "perform", false)
      [id || "#{fq}#perform", id ? "exact" : "unresolved"]
    end

    def classify_typed(n, name, recv, args, rt, base)
      cls = rt[:c]
      ent = @index.entities[cls]
      conf = rt[:conf]
      # Service-object convention: Foo.call(...) → Foo#call when there is no Foo.call
      if rt[:cls]
        if (id = find_method(cls, name, true))
          return add(base.merge(k: "CALL", label: "#{ent[:name]}.#{name}", target: id, conf: conf, rfields: @index.methods[id][:returns][:fields]))
        end
        if name == "new"
          init = find_method(cls, "initialize", false)
          return add(base.merge(k: "CALL", label: "#{ent[:name]}.new", target: init, conf: conf, constructs: cls)) if init
          return nil unless ent[:ar]
          return add(base.merge(k: "TRANSFORM", label: "#{ent[:name]}.new", constructs: cls, model: cls))
        end
        # ActionMailer: Mailer.action(...) invokes the instance method Mailer#action
        if ent[:lane] == "mail" && (id = find_method(cls, name, false))
          return add(base.merge(k: "CALL", label: "#{ent[:name]}.#{name}", target: id, conf: "convention", mail: true))
        end
        if %w[call perform run execute].include?(name) && (id = find_method(cls, name, false))
          return add(base.merge(k: "CALL", label: "#{ent[:name]}.#{name}", target: id, conf: "convention", rfields: @index.methods[id][:returns][:fields]))
        end
      else
        if (id = find_method(cls, name, false))
          return add(base.merge(k: "CALL", label: "#{recv ? text(recv, 30) + '.' : ''}#{name}", target: id, conf: conf,
                                rfields: @index.methods[id][:returns][:fields]))
        end
      end
      if ent[:ar] || ent[:table]
        if rt[:coll] && %w[<< push concat].include?(name)
          # appending to a has_many association saves the record (when the owner is persisted)
          sem = ActiveRecordDialect::PERSIST["save"] || {}
          inner = args.first.is_a?(Prism::CallNode) && %i[build new create].include?(args.first.name) && args.first.arguments ? args.first.arguments.arguments : []
          kv = kw_vals(inner)
          return add(base.merge(k: "WRITE", label: "#{ent[:name]}.#{name}", model: cls, table: ent[:table], persist: "append", sem: sem,
                                attrs: kv.keys, kv: kv, conf: conf, lifecycle_events: ActiveRecordDialect.callback_events(%w[validation save create])))
        end
        if name =~ /\Acreate_(\w+?)!?\z/ && (a = association(cls, $1)) && %w[has_one belongs_to].include?(a[:kind])
          tc = @index.resolve_const(a[:class_name], cls.split("::")) || @index.resolve_const(a[:class_name], cls.split("::")[0..-2])
          te = tc && @index.entities[tc]
          if te
            return add(base.merge(k: "WRITE", label: "#{te[:name]}.#{name}", model: tc, table: te[:table], persist: "create!",
                                  sem: ActiveRecordDialect::PERSIST["create!"], attrs: kw_keys(args), kv: kw_vals(args), conf: "convention",
                                  lifecycle_events: ActiveRecordDialect.callback_events(%w[validation save create])))
          end
        end
        if (sem = ActiveRecordDialect::PERSIST[name])
          attrs = sem[:attrs] == :positional ? (args.first.is_a?(Prism::SymbolNode) ? [args.first.unescaped] : []) : kw_keys(args)
          kv = sem[:attrs] == :positional ? (attrs.any? && args[1] ? { attrs[0] => text(args[1], 80) } : {}) : kw_vals(args)
          # `assoc << assoc.build(k: v)`: the record's fields live on the inner build/new call
          if kv.empty? && args.first.is_a?(Prism::CallNode) && %i[build new create create!].include?(args.first.name) && args.first.arguments
            kv = kw_vals(args.first.arguments.arguments)
          end
          return add(base.merge(k: "WRITE", label: "#{ent[:name]}#{rt[:cls] || rt[:coll] ? '.' : '#'}#{name}", model: cls, table: ent[:table],
                                persist: name, sem: sem, attrs: attrs, kv: kv, conf: conf, bulk: !!sem[:bulk] || !!rt[:coll],
                                lifecycle_events: ActiveRecordDialect.callback_events(sem[:lifecycle])))
        end
        if name.end_with?("=") && !name.end_with?("==") && column?(cls, name)
          return add(base.merge(k: "WRITE", label: "#{ent[:name]}##{name}", model: cls, table: ent[:table], attrs: [name.delete_suffix("=")],
                                kv: args.first ? { name.delete_suffix("=") => text(args.first, 80) } : {}, dirty: true, conf: conf))
        end
        if rt[:cls] || rt[:coll]
          q = ActiveRecordDialect::QUERY_ONE + ActiveRecordDialect::QUERY_MANY + ActiveRecordDialect::QUERY_SCALAR
          if q.include?(name) || scope_of(cls, name)
            return nil if %w[new build].include?(name)
            return add(base.merge(k: "READ", label: "#{ent[:name]}.#{name}", model: cls, table: ent[:table], query: name,
                                  scope: scope_of(cls, name)&.dig(:name), conf: conf, lazy: ActiveRecordDialect::QUERY_MANY.include?(name) || !!scope_of(cls, name)))
          end
        end
        if (a = association(cls, name))
          tc = @index.resolve_const(a[:class_name], cls.split("::")[0..-2])
          return add(base.merge(k: "READ", label: "#{ent[:name]}##{name}", model: tc, assoc: name, assoc_kind: a[:kind],
                                assoc_owner: a[:owner], table: tc && @index.entities[tc][:table], conf: conf, lazy: true))
        end
        if column?(cls, name)
          return nil if rt[:implicit] # plain attribute read on self is noise at this level
          return add(base.merge(k: "READ", label: "#{ent[:name]}##{name}", model: cls, attr: name.delete_suffix("?"), table: ent[:table], conf: conf, attr_read: true))
        end
        if %w[reload lock! valid? invalid? changed? persisted? new_record? errors].include?(name)
          return add(base.merge(k: "READ", label: "#{ent[:name]}##{name}", model: cls, conf: conf, query: name))
        end
      end
      if ent[:delegates] && (to = ent[:delegates][name])
        return add(base.merge(k: "CALL", label: "#{ent[:name]}##{name} → #{to}", delegate: to, conf: "convention", unknown: true, name: name))
      end
      return nil if rt[:implicit] && (BENIGN.include?(name) || ent[:attrs]&.include?(name) || n.variable_call? && @vars.key?(name))
      return nil if rt[:implicit] && name =~ /\A(params|request|response|session|cookies|flash|logger|head|t|l|url_for|\w+_path|\w+_url|respond_to|before_action|after_action)\z/
      add(base.merge(k: "CALL", label: "#{recv ? text(recv, 30) + '.' : ''}#{name}", unknown: true, name: name, recv_type: cls, conf: conf,
                     framework: rt[:implicit] || ent[:ar]))
    end

    def summarize
      eff = Hash.new { |h, k| h[k] = [] }
      @ops.each do |o|
        case o[:k]
        when "WRITE" then eff[:writes] << o[:i] unless o[:state] == "ivar"
        when "READ" then eff[:reads] << o[:i]
        when "SPAWN" then eff[:spawns] << o[:i]
        when "EMIT" then eff[:emits] << o[:i]
        when "THROW" then eff[:throws] << o[:i]
        when "CALL"
          eff[:external] << o[:i] if o[:external]
          eff[:calls] << o[:i] if o[:target]
          eff[:unknown] << o[:i] if o[:unknown]
        when "DECIDE" then eff[:decides] << o[:i]
        when "REGION" then eff[:regions] << o[:i]
        end
      end
      eff
    end
  end
end

if $PROGRAM_NAME == __FILE__
  root = ARGV[0] || "."
  rev = ARGV[1]
  t0 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  idx = Spatial::Index.new(Spatial::Source.new(root, rev)).build
  h = idx.to_h
  h[:stats] = { files: h[:files].size, entities: h[:entities].size, methods: h[:methods].size,
                ops: h[:methods].sum { |m| m[:ops].size },
                ms: ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t0) * 1000).round }
  $stdout.write(JSON.generate(h))
end
